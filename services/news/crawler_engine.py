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
import datetime
import json
import logging
import re
from typing import Any
from urllib.parse import parse_qs, quote, urljoin, urlparse

import httpx
from bs4 import BeautifulSoup

from services.news.catalog import (
    ChannelSpec,
    TenderSourceSpec,
    build_channel_list_url,
    get_source,
    list_sources,
    resolve_source_by_url_or_id,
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
        for li in soup.select("ul.search-list > li, ul.search-list li"):
            a = li.find("a", href=True)
            if not a:
                continue
            title = " ".join(((a.get("title") or a.get_text(" ", strip=True)) or "").split())
            href = urljoin("https://e.sinochemitc.com", a["href"].strip())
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
    """通用列表解析兜底：提取带有效中文标题与日期特征的公开公告链接。"""
    soup = BeautifulSoup(html or "", "html.parser")
    rows: list[dict[str, Any]] = []
    seen: set[str] = set()

    for a in soup.find_all("a", href=True):
        href_raw = (a.get("href") or "").strip()
        if not href_raw or href_raw.startswith(("javascript:", "#", "mailto:")):
            continue
        title = " ".join(((a.get("title") or a.get_text(" ", strip=True)) or "").split())
        if len(title) < 8 or len(title) > 220:
            continue
        if not re.search(r"[\u4e00-\u9fff]{4,}", title):
            continue
        full_url = urljoin(base_url, href_raw)
        if full_url in seen:
            continue
        seen.add(full_url)

        parent_txt = a.parent.get_text(" ", strip=True) if a.parent else title
        date_str = normalize_pub_date(parent_txt)
        rows.append({"title": title, "url": full_url, "pub_date": date_str if len(date_str) == 10 else ""})
        if len(rows) >= 30:
            break
    return rows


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

    async def crawl(
        self,
        *,
        source_ids: list[str] | None = None,
        biz_nets: list[str] | None = None,
        custom_urls: list[str] | None = None,
        channel_codes: list[str] | None = None,
        keywords: str = "",
        exclude_keywords: str = "",
        must_contain_keywords: str = "",
        lookback_hours: int = 72,
        max_pages: int = 2,
        max_items_per_source: int = 25,
        existing_fingerprints: set[str] | None = None,
    ) -> dict[str, Any]:
        target_specs: list[TenderSourceSpec] = []
        extra_urls: list[str] = []
        seen_spec_ids: set[str] = set()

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

        # 未指定任何来源时，默认精选高可用核心公开源（覆盖政务+公资+电网+石化+铁路邮政）
        if not target_specs and not extra_urls:
            for default_id in ("ccgp_gov", "ggzy_gov", "csg_supply", "chnenergy_bid", "sinochem_ebid", "chinapost_11185"):
                spec = get_source(default_id)
                if spec:
                    target_specs.append(spec)

        known_fps = set(existing_fingerprints or set())
        all_items: list[dict[str, Any]] = []
        errors: list[dict[str, str]] = []
        blocked: list[dict[str, str]] = []
        duplicates_skipped = 0

        primary_kw = ""
        if keywords:
            kw_parts = [k.strip() for k in re.split(r"[,，\s]+", keywords) if k.strip()]
            primary_kw = kw_parts[0] if kw_parts else ""

        async with httpx.AsyncClient(
            timeout=self.timeout,
            follow_redirects=True,
            headers=DEFAULT_HEADERS,
        ) as client:
            for spec in target_specs:
                if not GLOBAL_BREAKER.allow(spec.id):
                    st = GLOBAL_BREAKER.status_of(spec.id)
                    errors.append({
                        "site": spec.name,
                        "source_id": spec.id,
                        "error": f"源头处于连续失败冷却保护中（至 {st['open_until']}）",
                    })
                    continue

                try:
                    src_res = await self._crawl_spec(
                        client=client,
                        spec=spec,
                        channel_codes=channel_codes,
                        keyword=primary_kw,
                        lookback_hours=lookback_hours,
                        max_pages=max_pages,
                        max_items=max_items_per_source,
                        known_fps=known_fps,
                    )
                    all_items.extend(src_res["items"])
                    duplicates_skipped += src_res["duplicates"]
                    if src_res["blocked_reason"]:
                        blocked.append({"source_id": spec.id, "site": spec.name, "reason": src_res["blocked_reason"]})
                    if src_res["error"]:
                        errors.append({"source_id": spec.id, "site": spec.name, "error": src_res["error"]})
                        if not src_res["items"]:
                            GLOBAL_BREAKER.record_failure(spec.id, src_res["error"])
                    else:
                        GLOBAL_BREAKER.record_success(spec.id)
                except Exception as exc:
                    GLOBAL_BREAKER.record_failure(spec.id, str(exc))
                    errors.append({"source_id": spec.id, "site": spec.name, "error": str(exc)[:200]})
                    logger.warning("采集源头 %s 异常: %s", spec.id, exc)

            for raw_url in extra_urls[:5]:
                try:
                    custom_items, custom_dups = await self._crawl_custom_url(
                        client=client,
                        url=raw_url,
                        max_items=max_items_per_source,
                        known_fps=known_fps,
                    )
                    all_items.extend(custom_items)
                    duplicates_skipped += custom_dups
                except Exception as exc:
                    errors.append({"source_id": "custom", "site": raw_url, "error": str(exc)[:200]})

        filtered = filter_notices(
            all_items,
            keywords=keywords,
            exclude_keywords=exclude_keywords,
            must_contain_keywords=must_contain_keywords,
        )

        return {
            "total_crawled": len(all_items),
            "after_filter": len(filtered),
            "duplicates_skipped": duplicates_skipped,
            "sources_used": [s.id for s in target_specs] + extra_urls[:5],
            "results": filtered,
            "blocked_sites": blocked,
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
    ) -> dict[str, Any]:
        # 全国公共资源交易平台优先走公开 JSON 检索接口，速度与准确率远高于页面抓取
        if spec.id == "ggzy_gov":
            ggzy_res = await self._crawl_ggzy_api(
                client=client,
                spec=spec,
                channel_codes=channel_codes,
                keyword=keyword,
                lookback_hours=lookback_hours,
                max_pages=max_pages,
                max_items=max_items,
                known_fps=known_fps,
            )
            if ggzy_res["items"] or not ggzy_res["error"]:
                return ggzy_res

        selected_channels: list[ChannelSpec] = [
            ch for ch in spec.channels if (not channel_codes or ch.code in channel_codes)
        ]
        if not selected_channels:
            selected_channels = list(spec.channels[:2])
        elif not channel_codes:
            # 默认单次任务每个源头取前 2 个核心采购栏目，兼顾覆盖面与响应延迟
            selected_channels = selected_channels[:2]

        start_dt, end_dt = window_bounds(lookback_hours)
        collected: list[dict[str, Any]] = []
        duplicates = 0
        blocked_reason = ""
        last_err = ""

        for ch in selected_channels:
            if len(collected) >= max_items:
                break
            for page_no in range(1, max(1, max_pages) + 1):
                if len(collected) >= max_items:
                    break
                list_url = build_channel_list_url(
                    spec, ch.code, page=page_no, keyword=keyword, start_dt=start_dt, end_dt=end_dt
                )
                try:
                    resp = await client.get(list_url, headers={**DEFAULT_HEADERS, "Referer": spec.origin + "/"})
                    resp.raise_for_status()
                    html = resp.text
                except Exception as exc:
                    last_err = f"{ch.name}列表请求失败: {exc}"
                    break

                gate = detect_compliance_gate(html, str(resp.url))
                if gate:
                    blocked_reason = gate
                    return {"items": collected, "duplicates": duplicates, "blocked_reason": blocked_reason, "error": ""}

                rows = parse_list_rows_by_source(spec.id, html, list_url)
                if not rows and spec.engine_mode == "hybrid" and page_no == 1:
                    # 尝试可选受控本地浏览器渲染列表
                    browser_info = is_browser_available()
                    if browser_info["available"]:
                        rows, b_gate, b_err = await asyncio.to_thread(
                            self._fetch_hybrid_rows_sync, spec, list_url
                        )
                        if b_gate:
                            return {"items": collected, "duplicates": duplicates, "blocked_reason": b_gate, "error": ""}
                        if b_err:
                            last_err = b_err
                    else:
                        last_err = (
                            f"{spec.name}采用前端动态渲染，当前环境未安装可选浏览器驱动(selenium+Chrome)，已跳过动态列表"
                        )
                        break

                if not rows:
                    break

                stop_paging = False
                for row in rows:
                    if len(collected) >= max_items:
                        break
                    row_date = row.get("pub_date", "")
                    if row_date:
                        decision = judge_date(row_date, start_dt, end_dt)
                        if decision == "stop":
                            stop_paging = True
                            break
                        if decision != "take":
                            continue

                    fp = content_id(row["title"])
                    if not fp:
                        continue
                    if fp in known_fps:
                        duplicates += 1
                        continue

                    await self.pacer.wait("detail")
                    detail_text = ""
                    file_urls: list[str] = []
                    full_title = row["title"]
                    detail_url = row["url"]

                    try:
                        d_resp = await client.get(detail_url, headers={**DEFAULT_HEADERS, "Referer": list_url})
                        if d_resp.status_code == 200:
                            d_gate = detect_compliance_gate(d_resp.text, str(d_resp.url))
                            if d_gate:
                                return {
                                    "items": collected,
                                    "duplicates": duplicates,
                                    "blocked_reason": d_gate,
                                    "error": "",
                                }
                            detail_text, file_urls, d_title = extract_detail_and_files(d_resp.text, str(d_resp.url), spec)
                            if d_title and (full_title.endswith("...") or len(d_title) > len(full_title)):
                                full_title = d_title
                                fp = content_id(full_title)
                                if fp in known_fps:
                                    duplicates += 1
                                    continue
                    except Exception as d_exc:
                        logger.debug("详情请求失败 %s: %s", detail_url, d_exc)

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
                        purchase_method_hint=row.get("purchase_method", ""),
                        tender_end_time_hint=row.get("tender_end_time", ""),
                        extra_meta=row_extra,
                    )
                    collected.append(notice)

                if stop_paging:
                    break
                await self.pacer.wait("page")

        return {
            "items": collected,
            "duplicates": duplicates,
            "blocked_reason": blocked_reason,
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
    ) -> dict[str, Any]:
        """全国公共资源交易平台公开检索 JSON 接口（无需浏览器即可高速翻页与关键词搜索）。"""
        api_url = "https://deal.ggzy.gov.cn/ds/deal/dealList_find.jsp"
        start_dt, end_dt = window_bounds(max(lookback_hours, 24))
        deals = channel_codes or ["02", "01"]
        collected: list[dict[str, Any]] = []
        duplicates = 0
        last_err = ""

        for deal_code in deals[:2]:
            ch_label = "政府采购" if deal_code == "02" else "工程建设"
            for page_no in range(1, max(1, max_pages) + 1):
                if len(collected) >= max_items:
                    break
                form_data = {
                    "TIMEBEGIN_SHOW": start_dt.strftime("%Y-%m-%d"),
                    "TIMEEND_SHOW": end_dt.strftime("%Y-%m-%d"),
                    "TIMEBEGIN": start_dt.strftime("%Y-%m-%d"),
                    "TIMEEND": end_dt.strftime("%Y-%m-%d"),
                    "SOURCE_TYPE": "1",
                    "DEAL_TIME": "02",
                    "DEAL_CLASSIFY": deal_code,
                    "DEAL_STAGE": f"{deal_code}00",
                    "DEAL_PROVINCE": "0",
                    "DEAL_CITY": "0",
                    "DEAL_PLATFORM": "0",
                    "BID_SORT": "0",
                    "DEAL_TRADE": "0",
                    "isShowAll": "1",
                    "PAGENUMBER": str(page_no),
                    "FINDTXT": keyword or "",
                }
                try:
                    resp = await client.post(
                        api_url,
                        data=form_data,
                        headers={
                            **DEFAULT_HEADERS,
                            "Referer": "https://deal.ggzy.gov.cn/ds/deal/dealList.jsp",
                            "X-Requested-With": "XMLHttpRequest",
                        },
                    )
                    resp.raise_for_status()
                    payload = resp.json()
                except Exception as exc:
                    last_err = str(exc)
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
                    pub_date = normalize_pub_date(str(r.get("timeShow") or ""))
                    area = str(r.get("districtShow") or "")
                    stage_show = str(r.get("stageShow") or ch_label)

                    fp = content_id(title)
                    if not fp or fp in known_fps:
                        duplicates += 1
                        continue

                    detail_text = ""
                    file_urls: list[str] = []
                    await self.pacer.wait("detail")
                    try:
                        d_resp = await client.get(inner_url, headers={**DEFAULT_HEADERS, "Referer": detail_url})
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
                        )
                    )
                await self.pacer.wait("page")

        return {"items": collected, "duplicates": duplicates, "blocked_reason": "", "error": last_err if not collected else ""}

    def _fetch_hybrid_rows_sync(
        self,
        spec: TenderSourceSpec,
        url: str,
    ) -> tuple[list[dict[str, Any]], str, str]:
        """在受 Windows Job Object 守卫保护的无头浏览器中加载动态 SPA 列表（仅当本机安装 selenium 时触发）。"""
        import time

        try:
            with guarded_browser_session(headless=True) as driver:
                driver.get(url)
                time.sleep(2.5)
                html = driver.page_source or ""
                cur_url = driver.current_url or url
                gate = detect_compliance_gate(html, cur_url)
                if gate:
                    return [], gate, ""
                rows = parse_list_rows_by_source(spec.id, html, cur_url)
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
    ) -> tuple[list[dict[str, Any]], int]:
        resp = await client.get(url)
        resp.raise_for_status()
        if detect_compliance_gate(resp.text, str(resp.url)):
            return [], 0
        rows = parse_generic_list_rows(resp.text, url)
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
            await self.pacer.wait("detail")
            try:
                d_resp = await client.get(row["url"], headers={**DEFAULT_HEADERS, "Referer": url})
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
) -> list[dict[str, Any]]:
    """对采集到的结构化标讯执行多关键词评分、必含词与排除词过滤。"""
    kw_list = [k.strip() for k in re.split(r"[,，]+", keywords or "") if k.strip()]
    ex_list = [k.strip() for k in re.split(r"[,，]+", exclude_keywords or "") if k.strip()]
    must_list = [k.strip() for k in re.split(r"[,，]+", must_contain_keywords or "") if k.strip()]

    filtered: list[dict[str, Any]] = []
    for item in items:
        searchable = " ".join(
            str(item.get(k) or "")
            for k in ("title", "purchaser", "agency", "project_code", "area", "notice_type", "content")
        ).lower()

        if ex_list and any(ex.lower() in searchable for ex in ex_list):
            continue
        if must_list and not all(m.lower() in searchable for m in must_list):
            continue

        if kw_list:
            matched = [kw for kw in kw_list if kw.lower() in searchable]
            if not matched:
                continue
            # 标题命中权重更高，归一化到合理区间同时兼容原有评分展示
            title_low = str(item.get("title") or "").lower()
            title_hits = sum(1 for kw in matched if kw.lower() in title_low)
            score = round(min(1.0, len(matched) * 0.35 + title_hits * 0.25), 2)
            item["keyword_score"] = score
            meta = dict(item.get("extra_meta") or {})
            meta["matched_keywords"] = matched
            item["extra_meta"] = meta
        else:
            item.setdefault("keyword_score", 0.5)

        filtered.append(item)

    filtered.sort(key=lambda x: (x.get("keyword_score", 0), x.get("pub_date", "")), reverse=True)
    return filtered
