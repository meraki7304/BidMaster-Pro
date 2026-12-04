"""大纲生成 Skill v6.0.0 — 三路召回 + 结构化映射校验 + 覆盖度诊断。

核心能力：
1. 三路召回 build_outline_context(text, actx)：
   ① 锚点正则定位“投标文件格式/组成/构成/评标办法/评分标准”整章并抽取法定必备目录骨架；
   ② 全量 scoring_points（含 sp_id、分值、score_tiers）；
   ③ 全量 ★/▲ 条款与资格废标红线。
2. 节点增强：id、chapter_type、score_mapping[{sp_id, score}]、req_mapping[{req_id, marker, clause_no}]、target_words；
   顶层新增 coverage{unmapped_sp, unmapped_req, format_missing}。
3. 兼容兜底：Step1/Step2 保留"一级目录"/"二三级子目录"提示词契约；LLM 返回简版章节时采用双字词组+关键词重合度算法精准兜底填充映射。
"""

from __future__ import annotations

import copy
import json
import logging
import re
import time
from typing import Any
from uuid import uuid4

from core.skill_engine.base import Skill, SkillContext, SkillResult
from services.generate.skills.content_gen_skill import (
    SECTION_SKELETONS,
    classify_chapter_type,
    estimate_chapter_target_words,
)

logger = logging.getLogger(__name__)

_FORMAT_ANCHOR_RE = re.compile(
    r"(?:投标文件(?:的)?(?:组成|构成|格式|编制|内容|目录)|响应文件(?:的)?(?:组成|构成|格式|编制|内容|目录)|"
    r"报价文件(?:的)?(?:组成|构成|格式)|标书(?:的)?(?:组成|格式)|"
    r"(?<![采技合需验设])(?:投标|响应|报价|标书)?附件格式|评标办法|评分标准)"
)
_FORMAT_ONLY_RE = re.compile(
    r"(?:投标文件(?:的)?(?:组成|构成|格式|编制|内容|目录)|响应文件(?:的)?(?:组成|构成|格式|编制|内容|目录)|"
    r"报价文件(?:的)?(?:组成|构成|格式)|标书(?:的)?(?:组成|格式)|"
    r"(?<![采技合需验设])(?:投标|响应|报价|标书)?附件格式)"
)
_EXPLICIT_BID_FORMAT_RE = re.compile(
    r"(?:投标文件|响应文件|报价文件|标书)"
)
_NON_BID_FORMAT_LINE_RE = re.compile(
    r"(?:采购需求|技术需求|合同条款|合同范本|验收标准|工程量清单|图纸清单)"
)
_META_INSTRUCTION_HEADING_RE = re.compile(
    r"^(?:编制说明|编写说明|填写说明|填表说明|格式说明|注意事项|装订要求|签署要求|密封要求|目录说明|总体要求|一般要求|编制要求)$"
)
_ATTACH_NOTE_ONLY_RE = re.compile(
    r"^(?:[（(【\[]?(?:格式|范本|样表|示例|参考格式|如适用|可自拟|格式自拟|自拟格式|加盖公章|详见下表|见下表|注[：:].*|说明[：:].*|填表说明.*|本表.*)[）)】\]]?)$"
)
_MAJOR_HEADING_RE = re.compile(
    r"^(?:#{1,2}\s+\S|第[一二三四五六七八九十百零\d]+(?:章|部分|篇)\s*\S)"
)
_CHAPTER_LEVEL_RE = re.compile(
    r"^(?:#{1,2}\s+)?第([一二三四五六七八九十百零\d]+)(章|篇|部分|册|卷)\s*[：:、.．\-\s]*(.*)$"
)
# 仅匹配单级目录条目，排除 1.1 / 3.1.1 等多级正文编号
_LIST_ITEM_RE = re.compile(
    r"^(?:（([一二三四五六七八九十\d]+)）|\(([一二三四五六七八九十\d]+)\)|"
    r"([一二三四五六七八九十]+)[、.．]\s*|(\d+)(?!\.\d)[、.．)]\s*)(.+)$"
)
# 标准附件/格式/附表条目（支持 附件1 / 附件一 / 附件 12 / 附件3-1 / 格式1 / 附表二 / 样表1 等）
_ATTACHMENT_ITEM_RE = re.compile(
    r"^(?:#{1,6}\s*)?((?:附件|附表|格式|样表|文件格式|表格)\s*"
    r"(?:[一二三四五六七八九十百零]+|\d+)(?:[-—.．]\d+)?)"
    r"(?:(?:\s*[：:、.．\-—]\s*|\s+)(.*)|\s*)$"
)
# 分册/部分标题关键词（必须显式含 文件/分册/部分/标/册/卷 后缀，避免把普通章节“资格审查”误判为分册）
_VOLUME_KEYWORD_RE = re.compile(
    r"(?:资格(?:证明|审查)?(?:文件|分册|部分|标|册|卷)|商务(?:及|与|和)?技术(?:文件|分册|部分|标|册|卷)|"
    r"技术(?:及|与|和)?商务(?:文件|分册|部分|标|册|卷)|商务(?:文件|分册|标|册|卷)|技术(?:文件|分册|标|册|卷)|"
    r"价格(?:文件|分册|部分|标|册|卷)|报价(?:文件|分册|部分|标|册|卷)|资信(?:文件|分册|标|册|卷)|"
    r"经济(?:文件|分册|标|册|卷)|开标一览表(?:分册|文件)|综合(?:文件|标)|服务(?:文件|标))$"
)
_VOLUME_PART_RE = re.compile(
    r"^(?:#{1,4}\s*)?(第[一二三四五六七八九十\d]+(?:部分|册|卷))\s*[：:、.．\-—\s]*(.+)$"
)
_TOC_LINE_RE = re.compile(r"(?:[.·…\-_]{4,}|\s{4,})\s*\d+\s*$")
_LEAD_IN_PHRASE_RE = re.compile(
    r"(?:应包括|包括以下|包括下列|由以下|由下列|组成如下|构成如下|如下内容|详见下表|详见附件|分为以下|由下列.*组成)"
)
_SKIP_ITEM_TITLE_RE = re.compile(
    r"^(?:目\s*录|附件目录|附件清单|格式目录|格式清单|投标文件格式目录|响应文件格式目录|说明|注意事项|备注|附注)$"
)
# 过滤附件正文里的承诺条款/句式，防止把函件第1条/第2条误提取为目录章节
_PROSE_ITEM_START_RE = re.compile(
    r"^(?:我方|本公司|本单位|本企业|本人|贵方|采购人|招标人|投标人应|投标人须|供应商应|供应商须|"
    r"投标文件应|响应文件应|如[果若]|若|凡|为确保|根据|按照|依据|严格|保证|同意|确认|郑重|"
    r"承诺|遵守|接受|承担|注[：:]|说明[：:]|提示[：:]|备注[：:]|致[：:])"
)
_ATTACHMENT_PROSE_FOLLOW_RE = re.compile(
    r"^(?:至附件|至格式|至附表|[、,，](?:附件|格式|附表)|为|须|应|由|中|的|均|不得|必须|应当|需要|可)"
)
_FORM_CHAPTER_KEYWORD_RE = re.compile(
    r"(?:封面|目录|索引|投标函|响应函|报价|价格|一览表|构成表|明细表|汇总表|清单表|偏离表|响应表|"
    r"法定代表人|身份证明|授权|委托书|承诺书|声明|保证金|退还|开户|基本情况表|企业概况表|"
    r"营业执照|资格证明|资质证明|审计|纳税|社保|信用|业绩表|人员表|简历表|设备表|样表|附表|格式|函$|书$|表$)"
)
_NARRATIVE_PROPOSAL_RE = re.compile(
    r"(?:总体技术|技术方案|实施方案|施工组织|组织设计|项目管理|售后服务方案|运维方案|培训方案|应急(?:保障)?方案|质量保障方案|安全管理方案)"
)
_SIBLING_STOP_HEADINGS_RE = re.compile(
    r"(?:投标报价|投标有效期|投标保证金|投标文件的签署|投标文件的密封|密封和标记|投标文件的递交|"
    r"开标|评标|合同授予|纪律和监督|需要补充的其他内容|合同条款|合同范本|采购需求|技术需求|评标办法|评分标准)"
)
_CN_DIGITS: dict[str, int] = {
    "零": 0, "〇": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4,
    "五": 5, "六": 6, "七": 7, "八": 8, "九": 9,
}
_DISTINCT_CONFLICT_PAIRS: tuple[tuple[str, str], ...] = (
    ("商务", "技术"),
    ("资格", "价格"),
    ("资格", "报价"),
    ("技术", "价格"),
    ("技术", "报价"),
    ("保密", "廉洁"),
    ("保密", "诚信"),
    ("廉洁", "诚信"),
    ("身份证明", "授权"),
    ("一览表", "构成表"),
    ("一览表", "分项报价"),
    ("一览表", "明细表"),
    ("报价一览表", "报价说明"),
    ("封面", "索引"),
)
_VALID_CHAPTER_TYPES = frozenset(SECTION_SKELETONS.keys())
_LOCKED_NON_NARRATIVE_TYPES = frozenset({"form", "pricing", "cover", "index"})
_STOP_BIGRAMS = {
    "投标", "文件", "招标", "项目", "方案", "部分", "内容", "要求", "说明", "标准",
    "评分", "细则", "设计", "建设", "系统", "服务", "管理", "相关", "以及", "及其",
    "等级", "保护", "能力", "评价", "指标", "体系", "情况", "响应", "综合", "评审",
    "质量", "保障", "控制", "规范", "措施", "总体", "核心", "主要", "基本", "其他",
}


def _parse_cn_or_arabic_num(token: str) -> int | None:
    """将中文数字或阿拉伯数字（如 '十二' / '12' / '03'）转为整数。"""
    s = (token or "").strip()
    if not s:
        return None
    if s.isdigit():
        return int(s)
    total = 0
    current = 0
    matched = False
    for ch in s:
        if ch in _CN_DIGITS:
            current = _CN_DIGITS[ch]
            matched = True
        elif ch == "十":
            total += (current if current > 0 else 1) * 10
            current = 0
            matched = True
        elif ch == "百":
            total += (current if current > 0 else 1) * 100
            current = 0
            matched = True
        else:
            return None
    total += current
    return total if matched and total > 0 else None


def _normalize_attachment_code_key(code: str) -> tuple[str, str] | None:
    """将 '附件 1' / '附件01' / '附件一' / '附件3-1' 归一化为可比对键 ('附件', '1') / ('附件', '3-1')。"""
    raw = re.sub(r"\s+", "", str(code or ""))
    m = re.match(
        r"^(附件|附表|格式|样表|文件格式|表格)([一二三四五六七八九十百零]+|\d+)(?:[-—.．](\d+))?$",
        raw,
    )
    if not m:
        return None
    prefix, num_part, sub_part = m.group(1), m.group(2), m.group(3)
    num_val = _parse_cn_or_arabic_num(num_part)
    if num_val is None:
        return None
    canon_prefix = "附件" if prefix in ("附件", "附表", "表格") else ("格式" if prefix in ("格式", "文件格式", "样表") else prefix)
    num_str = f"{num_val}-{int(sub_part)}" if sub_part else str(num_val)
    return canon_prefix, num_str


def _extract_attachment_code_from_title(title: str) -> tuple[str, str]:
    """从标题中分离标准附件编号与核心名称，例如 '附件3：分项报价表（含税）' -> ('附件3', '分项报价表（含税）')。"""
    s = re.sub(r"^#{1,6}\s*", "", str(title or "").strip())
    m = _ATTACHMENT_ITEM_RE.match(s)
    if not m:
        return "", s
    code = re.sub(r"\s+", "", m.group(1))
    name = (m.group(2) or "").strip()
    return code, name


def _clean_format_item_title(raw: str) -> str:
    """清洗提取的目录/附件标题：保留完整名称及合理冒号/括号后缀，仅去除尾注与冗余标点。"""
    s = re.sub(r"^#{1,6}\s*", "", str(raw or "").strip())
    # 去除行尾孤立页码（如 "... 12"）与制表符
    s = re.sub(r"\t+", " ", s)
    s = re.sub(r"\s{3,}\d{1,3}\s*$", "", s)
    # 仅截掉句号之后显式的填表说明/注释，不切掉标题自身的括号和冒号名称
    s = re.split(r"[。；;]\s*(?:注[：:]|说明[：:]|提示[：:]|备注[：:]|本表|以上)", s)[0]
    s = re.sub(r"\s+(?:注[：:]|说明[：:]|备注[：:]).*$", "", s)
    s = s.strip().rstrip("：:；;。，,")
    # 规范多余空格但保留原字词
    s = re.sub(r"\s{2,}", " ", s)
    return s


def _is_likely_prose_line(text: str) -> bool:
    """判断是否为条款正文/填表说明而非目录或附件标题。"""
    s = (text or "").strip()
    if not s:
        return True
    if "|" in s or "____" in s or "＿＿" in s:
        return True
    if _PROSE_ITEM_START_RE.match(s):
        return True
    if _LEAD_IN_PHRASE_RE.search(s):
        return True
    if _SKIP_ITEM_TITLE_RE.match(s):
        return True
    if s.endswith("。") and len(s) > 18:
        return True
    if re.search(r"(?:人民币|日历天|无效投标|按无效|否决投标|废标|加盖公章|签字盖章|不得修改)", s):
        return True
    # 包含多个中文逗号/句号的长句通常是正文说明
    if (s.count("，") + s.count("。")) >= 2 and len(s) > 26:
        return True
    return False


def _classify_format_item_type(title: str, *, is_volume: bool = False, is_attachment: bool = False) -> str:
    """为从招标文件格式提取的节点判定 chapter_type（表单附件统一标注 'form'）。"""
    t = str(title or "").strip()
    if is_volume:
        if any(k in t for k in ("价格", "报价", "经济")):
            return "form"
        if any(k in t for k in ("资格", "资信")) and "技术" not in t:
            return "business"
        if any(k in t for k in ("商务技术", "技术商务", "技术")):
            return "tech"
        if "商务" in t:
            return "business"
        return classify_chapter_type(t)

    if is_attachment:
        # 仅当明确为纯长文叙事方案（不含 表/函/书/声明/证明/封面/目录/报价）时归入叙事类，其余标准附件均为 form
        if _NARRATIVE_PROPOSAL_RE.search(t) and not re.search(r"(?:表|函|承诺书|声明|证明|封面|目录|报价|价格)$", t):
            if any(k in t for k in ("售后", "运维", "维保", "培训", "应急")):
                return "service"
            if any(k in t for k in ("实施", "施工组织", "项目管理", "质量保障", "安全管理")) and "技术" not in t:
                return "impl"
            return "tech"
        return "form"

    if _FORM_CHAPTER_KEYWORD_RE.search(t) and not _NARRATIVE_PROPOSAL_RE.search(t):
        return "form"
    return classify_chapter_type(t)


def _is_volume_heading_line(line: str) -> tuple[bool, str]:
    """检测一行是否为分册标题（如 '第一部分 资格文件' / '一、商务技术文件' / '（三）价格文件'）。"""
    s = _clean_format_item_title(line)
    if not s or len(s) > 45 or _is_likely_prose_line(s):
        return False, ""

    m_part = _VOLUME_PART_RE.match(s)
    if m_part:
        part_prefix = m_part.group(1).strip()
        part_body = m_part.group(2).strip().strip("：:、.．")
        if 2 <= len(part_body) <= 30 and not _SIBLING_STOP_HEADINGS_RE.search(part_body):
            # 确认属于投标分册内容（包含分册关键词，或标号从第一部分开始且语义为投标组成）
            if _VOLUME_KEYWORD_RE.search(part_body) or any(
                k in part_body for k in ("资格", "商务", "技术", "价格", "报价", "资信", "经济", "开标", "服务", "综合", "证明")
            ):
                return True, f"{part_prefix} {part_body}"

    m_list = _LIST_ITEM_RE.match(s)
    if m_list:
        body = m_list.group(5).strip().strip("：:、.．")
        if 2 <= len(body) <= 24 and _VOLUME_KEYWORD_RE.search(body):
            return True, body

    # 纯标题形式（如 '## 资格文件' 或单独一行 '商务技术文件'）
    if 3 <= len(s) <= 20 and _VOLUME_KEYWORD_RE.match(s):
        return True, s

    return False, ""


def _resolve_outline_temperature(llm: Any, explicit_temp: Any = None) -> float | None:
    """C1 温度裁定：AgentScopedLLM 默认传 None 以尊重用户配置的 Agent 温度；裸网关回退 0.2。"""
    if explicit_temp is not None:
        return float(explicit_temp)
    if hasattr(llm, "agent_key"):
        return None
    return 0.2


def _bigrams(text: str) -> set[str]:
    clean = re.sub(r"[^\u4e00-\u9fffA-Za-z0-9]+", "", (text or "").lower())
    if len(clean) < 2:
        return {clean} if clean else set()
    return {clean[i : i + 2] for i in range(len(clean) - 1) if clean[i : i + 2] not in _STOP_BIGRAMS}


def _keyword_bigram_score(query_text: str, candidate_text: str) -> float:
    """基于关键词（jieba/编号）+ 双字词组重合度的语义匹配得分（替代旧单字重合）。"""
    from services.check.skills._passage_matcher import extract_query_keywords

    q = (query_text or "").strip()
    c = (candidate_text or "").strip()
    if not q or not c:
        return 0.0

    ql = q.lower()
    cl = c.lower()
    score = 0.0
    if len(ql) >= 2 and (ql in cl or (len(cl) >= 2 and cl in ql)):
        score += 12.0

    kws = extract_query_keywords([q], max_keywords=16)
    for kw in kws:
        if kw in _STOP_BIGRAMS:
            continue
        if kw.lower() in cl:
            score += 4.0

    bg_q = _bigrams(q)
    bg_c = _bigrams(c)
    if bg_q and bg_c:
        overlap = len(bg_q & bg_c)
        score += overlap * 2.5

    return score


def _extract_attachment_title_from_following_lines(
    seg_lines: list[str],
    start_idx: int,
    *,
    max_non_empty: int = 5,
) -> tuple[str, int | None]:
    """当“附件一”独占一行时，向下最多扫描 5 条非空行（兼容空行、填表说明与 Markdown 表格首行标题格）提取真实附件名。"""
    total = len(seg_lines)
    look = start_idx
    seen_non_empty = 0

    while look < total and seen_non_empty < max_non_empty:
        nxt_st = seg_lines[look].strip()
        if not nxt_st:
            look += 1
            continue
        seen_non_empty += 1

        # 遇到下一个附件、分册或新章节边界立即停止，防止跨附件借名
        if (
            _ATTACHMENT_ITEM_RE.match(nxt_st)
            or _is_volume_heading_line(nxt_st)[0]
            or _CHAPTER_LEVEL_RE.match(nxt_st)
        ):
            break

        if _TOC_LINE_RE.search(nxt_st):
            look += 1
            continue

        # 兼容 Markdown 表格首行标题格，如 "| 开标一览表 |" 或 "| 开标一览表 | 开标一览表 |"
        if nxt_st.startswith("|"):
            cells = [c.strip() for c in nxt_st.strip("|").split("|")]
            if cells and all((not c or bool(re.fullmatch(r"[:\-\s]+", c))) for c in cells):
                look += 1
                continue
            unique_cells: list[str] = []
            for c in cells:
                c_clean = _clean_format_item_title(c)
                if c_clean and c_clean not in unique_cells:
                    unique_cells.append(c_clean)
            if len(unique_cells) == 1:
                cand_cell = unique_cells[0]
                if (
                    2 <= len(cand_cell) <= 50
                    and not _is_likely_prose_line(cand_cell)
                    and not _SKIP_ITEM_TITLE_RE.match(cand_cell)
                    and not _ATTACH_NOTE_ONLY_RE.match(cand_cell)
                ):
                    return cand_cell, None
            elif len(unique_cells) == 2:
                cand_first = unique_cells[0]
                if (
                    2 <= len(cand_first) <= 28
                    and _FORM_CHAPTER_KEYWORD_RE.search(cand_first)
                    and not _is_likely_prose_line(cand_first)
                    and not _ATTACH_NOTE_ONLY_RE.match(cand_first)
                ):
                    return cand_first, None
            look += 1
            continue

        # 跳过纯填表说明/格式注释行，继续向下查找真正的居中函件名或表名
        if _ATTACH_NOTE_ONLY_RE.match(nxt_st) or _SKIP_ITEM_TITLE_RE.match(nxt_st):
            look += 1
            continue
        if _is_likely_prose_line(nxt_st):
            look += 1
            continue

        cand_nxt = _clean_format_item_title(nxt_st)
        if (
            2 <= len(cand_nxt) <= 75
            and not _is_likely_prose_line(cand_nxt)
            and not _SKIP_ITEM_TITLE_RE.match(cand_nxt)
            and not _ATTACH_NOTE_ONLY_RE.match(cand_nxt)
        ):
            return cand_nxt, look + 1
        look += 1

    return "", None


def _format_tree_has_narrative(format_tree: list[dict[str, Any]]) -> bool:
    """判断 format_tree 中是否已包含至少一个技术/实施/售后等叙事方案章节。"""
    for node in format_tree or []:
        if not isinstance(node, dict):
            continue
        ct = str(node.get("chapter_type") or "").strip().lower()
        if ct in ("tech", "impl", "service"):
            return True
        if _NARRATIVE_PROPOSAL_RE.search(str(node.get("title") or "")):
            return True
        for ch in node.get("children") or []:
            if not isinstance(ch, dict):
                continue
            cct = str(ch.get("chapter_type") or "").strip().lower()
            if cct in ("tech", "impl", "service"):
                return True
            if _NARRATIVE_PROPOSAL_RE.search(str(ch.get("title") or "")):
                return True
    return False


def _is_form_only_format_tree(format_tree: list[dict[str, Any]]) -> bool:
    """判断 format_tree 是否全部由非叙事表单样表（form/pricing/cover/index）组成，没有任何叙事方案章或多分册。"""
    if not format_tree:
        return False
    vol_count = sum(1 for n in format_tree if isinstance(n, dict) and n.get("is_volume"))
    if vol_count >= 2:
        return False
    if _format_tree_has_narrative(format_tree):
        return False
    for node in format_tree:
        if not isinstance(node, dict):
            continue
        ct = str(node.get("chapter_type") or "").strip().lower()
        if ct not in _LOCKED_NON_NARRATIVE_TYPES:
            return False
        for ch in node.get("children") or []:
            if not isinstance(ch, dict):
                continue
            cct = str(ch.get("chapter_type") or "").strip().lower()
            if cct not in _LOCKED_NON_NARRATIVE_TYPES:
                return False
    return True


def _is_complete_format_spec(format_tree: list[dict[str, Any]]) -> bool:
    """判断提取到的 format_tree 是否构成完整标书目录约束。

    当全部节点均为非叙事表单类（无多分册且无任何 tech/impl/service 叙事主章）时强制返回 False，
    绝不把零散的 8 个纯样表当作完整标书删光技术/实施/售后主章。
    """
    if not format_tree:
        return False
    if _is_form_only_format_tree(format_tree):
        return False
    return len(format_tree) >= 3 or any(bool(s.get("is_volume")) for s in format_tree)


def _inspect_format_tree(tree: list[dict[str, Any]]) -> dict[str, Any]:
    """诊断单个 format_tree 的结构特征，供段间择优打分与层级融合使用。"""
    has_narrative = _format_tree_has_narrative(tree)
    is_form_only = _is_form_only_format_tree(tree)
    has_biz_or_qual = False
    non_attachment_top_n = 0
    for node in tree or []:
        if not isinstance(node, dict):
            continue
        if not node.get("is_attachment"):
            non_attachment_top_n += 1
        title = str(node.get("title") or "")
        ct = str(node.get("chapter_type") or "").strip().lower()
        if ct in ("business", "form", "pricing", "deviation") or any(
            k in title for k in ("投标函", "响应函", "资格", "商务", "报价", "价格", "资信")
        ):
            has_biz_or_qual = True
    return {
        "has_narrative": has_narrative,
        "is_form_only": is_form_only,
        "has_biz_or_qual": has_biz_or_qual,
        "non_attachment_top_n": non_attachment_top_n,
    }


def _classify_attachment_bucket(title: str, chapter_type: str = "") -> str:
    """将标准附件归类到语义桶（pricing / bid_letter / qualification / business / tech），用于层级挂载。"""
    t = str(title or "")
    ct = str(chapter_type or "").strip().lower()
    if ct in ("tech", "impl", "service") or (
        _NARRATIVE_PROPOSAL_RE.search(t) and not re.search(r"(?:偏离表|报价|价格|函$|承诺书|声明|证明)$", t)
    ):
        return "tech"
    if any(k in t for k in ("开标一览表", "报价一览表", "价格一览表", "分项报价", "报价明细", "价格构成", "报价表", "报价说明", "投标报价")) and "业绩" not in t:
        return "pricing"
    if any(k in t for k in ("投标函", "响应函", "报价函")):
        return "bid_letter"
    if any(k in t for k in ("技术偏离", "技术参数", "技术规格")):
        return "tech"
    if any(
        k in t
        for k in (
            "资格", "营业执照", "法定代表人", "法人", "授权", "委托", "身份证明",
            "无重大违法", "声明", "承诺书", "保证金", "信用", "纳税", "社保",
            "审计", "联合体", "中小企业", "廉洁", "保密", "反商业贿赂",
        )
    ):
        return "qualification"
    return "business"


def _mount_attachment_into_tree(
    format_tree: list[dict[str, Any]],
    att_node: dict[str, Any],
) -> bool:
    """将标准附件按语义收拢挂载到对应的资格/商务/报价主章（或分册）下作为二级子节点，绝不平铺取代顶层主章。"""
    if not format_tree:
        return False

    att_title = str(att_node.get("title") or "").strip()
    att_core = _norm_core_title_for_match(att_title)
    att_code = str(att_node.get("attachment_code") or "").strip()
    att_code_key = _normalize_attachment_code_key(att_code) if att_code else None
    bucket = _classify_attachment_bucket(att_title, str(att_node.get("chapter_type") or ""))

    # 避免重复挂载（按附件编号或核心标题查重）
    for top in format_tree:
        top_title = str(top.get("title") or "")
        top_code = str(top.get("attachment_code") or "")
        if not top_code:
            top_code, _ = _extract_attachment_code_from_title(top_title)
        if att_code_key and top_code and _normalize_attachment_code_key(top_code) == att_code_key:
            return True
        if att_core and _norm_core_title_for_match(top_title) == att_core and not top.get("children"):
            # 顶层已有同名主章（如“投标函”对应“附件一 投标函”），直接把附件作为子项或补充编号
            if att_code and not top.get("attachment_code"):
                top["attachment_code"] = att_code
            return True
        for ch in top.get("children") or []:
            ch_title = str(ch.get("title") or "")
            ch_code = str(ch.get("attachment_code") or "")
            if not ch_code:
                ch_code, _ = _extract_attachment_code_from_title(ch_title)
            if att_code_key and ch_code and _normalize_attachment_code_key(ch_code) == att_code_key:
                return True
            if att_core and _norm_core_title_for_match(ch_title) == att_core:
                return True

    best_top: dict[str, Any] | None = None
    best_score = -1.0
    for top in format_tree:
        if top.get("is_attachment"):
            continue
        top_title = str(top.get("title") or "")
        top_ct = str(top.get("chapter_type") or "").strip().lower()
        sc = 0.0
        if bucket == "pricing":
            if any(k in top_title for k in ("报价", "价格", "经济", "开标一览")):
                sc += 16.0
            elif "商务" in top_title or top_ct == "business":
                sc += 8.0
            elif any(k in top_title for k in ("投标函", "资格", "资信")) or top_ct == "form":
                sc += 4.0
        elif bucket == "bid_letter":
            if any(k in top_title for k in ("投标函", "响应函")):
                sc += 16.0
            elif any(k in top_title for k in ("资格", "资信")) or top_ct == "business":
                sc += 10.0
            elif "商务" in top_title:
                sc += 9.0
        elif bucket == "qualification":
            if any(k in top_title for k in ("资格", "资信", "证明")):
                sc += 16.0
            elif "商务" in top_title or top_ct == "business":
                sc += 10.0
            elif any(k in top_title for k in ("投标函", "响应函")) or top_ct == "form":
                sc += 6.0
        elif bucket == "business":
            if any(k in top_title for k in ("商务", "资信", "偏离")):
                sc += 16.0
            elif any(k in top_title for k in ("资格", "证明")) or top_ct == "business":
                sc += 9.0
            elif any(k in top_title for k in ("报价", "价格")):
                sc += 5.0
        else:  # tech
            if any(k in top_title for k in ("技术", "方案", "实施", "售后", "服务")) or top_ct in ("tech", "impl", "service"):
                sc += 14.0
            elif "商务" in top_title:
                sc += 6.0

        # 非技术纯表单不轻易塞进纯技术/实施/售后主章
        if bucket != "tech" and top_ct in ("tech", "impl", "service") and "商务" not in top_title:
            sc -= 10.0

        sc += _keyword_bigram_score(att_title, top_title) * 0.25
        if sc > best_score:
            best_score = sc
            best_top = top

    if best_top is not None and best_score >= 2.0:
        best_top.setdefault("children", []).append(att_node)
        return True

    # 若顶层全是纯技术章无资格/商务/报价章，新建“投标文件格式附件”归拢挂载
    container = next(
        (n for n in format_tree if str(n.get("title") or "") == "投标文件格式附件"),
        None,
    )
    if container is None:
        container = {
            "title": "投标文件格式附件",
            "format_locked": True,
            "chapter_type": "business",
            "children": [],
        }
        format_tree.insert(0, container)
    container["children"].append(att_node)
    return True


def _group_pure_form_attachments(format_tree: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """当招标文件仅给出 ≥4 个零散纯表单附件（无分册、无叙事主章）时，按语义归拢为必备资格商务与报价主章（附件作为锁定二级节点）。"""
    pricing_children: list[dict[str, Any]] = []
    qual_biz_children: list[dict[str, Any]] = []

    for node in format_tree or []:
        if not isinstance(node, dict):
            continue
        child_copy = copy.deepcopy(node)
        child_copy["format_locked"] = True
        child_copy.setdefault("children", [])
        bucket = _classify_attachment_bucket(
            str(child_copy.get("title") or ""),
            str(child_copy.get("chapter_type") or ""),
        )
        if bucket == "pricing":
            pricing_children.append(child_copy)
        else:
            qual_biz_children.append(child_copy)

    grouped: list[dict[str, Any]] = []
    if qual_biz_children:
        grouped.append({
            "title": "投标函及资格商务证明文件",
            "chapter_type": "business",
            "format_locked": False,
            "_form_group_container": True,
            "children": qual_biz_children,
        })
    if pricing_children:
        grouped.append({
            "title": "报价文件",
            "chapter_type": "pricing",
            "format_locked": False,
            "_form_group_container": True,
            "children": pricing_children,
        })
    return grouped


def _parse_format_segment_structure(seg_lines: list[str]) -> dict[str, Any]:
    """从单个“投标文件格式/组成”段落中提取完整分册层级与全部标准附件（不截断数量与全称）。"""
    # 预扫描确认该段是否以显式 附件N/格式N/附表N 为主线
    explicit_attachment_count = 0
    for raw_ln in seg_lines[1:]:
        st = raw_ln.strip()
        if not st or st.startswith("|") or _TOC_LINE_RE.search(st):
            continue
        m_att = _ATTACHMENT_ITEM_RE.match(st)
        if m_att:
            rest = (m_att.group(2) or "").strip()
            if not rest or (not _ATTACHMENT_PROSE_FOLLOW_RE.match(rest) and not _is_likely_prose_line(rest)):
                explicit_attachment_count += 1

    has_explicit_attachments = explicit_attachment_count >= 2

    tree: list[dict[str, Any]] = []
    volumes: list[dict[str, Any]] = []
    vol_by_norm: dict[str, dict[str, Any]] = {}
    attachments: list[dict[str, Any]] = []
    att_by_code: dict[tuple[str, str], dict[str, Any]] = {}
    seen_titles: set[str] = set()

    current_volume: dict[str, Any] | None = None
    inside_attachment_body = False
    has_cn_main_headings = False

    def _norm_title_key(t: str) -> str:
        base = re.sub(r"^(?:第[一二三四五六七八九十百零\d]+(?:部分|册|卷|章|篇)\s*)", "", t.strip())
        return re.sub(r"[\s：:、.．\-—（）()《》【】]+", "", base).lower()

    def _ensure_volume(vol_title: str) -> dict[str, Any]:
        nk = _norm_title_key(vol_title)
        if nk in vol_by_norm:
            return vol_by_norm[nk]
        vol_node: dict[str, Any] = {
            "title": vol_title,
            "is_volume": True,
            "format_locked": True,
            "chapter_type": _classify_format_item_type(vol_title, is_volume=True),
            "children": [],
        }
        vol_by_norm[nk] = vol_node
        volumes.append(vol_node)
        tree.append(vol_node)
        seen_titles.add(nk)
        return vol_node

    idx = 1
    total = len(seg_lines)
    while idx < total:
        raw_ln = seg_lines[idx]
        st = raw_ln.strip()
        idx += 1

        if not st or st.startswith("|") or _TOC_LINE_RE.search(st):
            continue

        # 1) 优先识别标准附件/格式/附表条目（支持跨多行：第一行“附件1”，向下扫描前 5 非空行含表格首行标题格）
        m_att = _ATTACHMENT_ITEM_RE.match(st)
        if m_att:
            raw_code = re.sub(r"\s+", "", m_att.group(1))
            raw_name = (m_att.group(2) or "").strip()
            code_key = _normalize_attachment_code_key(raw_code)
            if code_key is not None:
                if raw_name and (_ATTACHMENT_PROSE_FOLLOW_RE.match(raw_name) or _is_likely_prose_line(raw_name)):
                    continue

                # 跨行格式：“附件一”独占一行，向下最多扫描 5 非空行提取真实名称（兼容空行/填表说明/表格首行标题）
                if not raw_name:
                    extracted_name, next_idx = _extract_attachment_title_from_following_lines(
                        seg_lines, idx, max_non_empty=5
                    )
                    if extracted_name:
                        raw_name = extracted_name
                        if next_idx is not None:
                            idx = next_idx

                clean_name = _clean_format_item_title(raw_name) if raw_name else ""
                if clean_name and (_is_likely_prose_line(clean_name) or len(clean_name) > 75):
                    continue

                if raw_name:
                    full_title = _clean_format_item_title(st) if (m_att.group(2) or "").strip() else f"{raw_code} {clean_name}"
                else:
                    full_title = raw_code

                if len(full_title) > 90:
                    continue

                inside_attachment_body = True

                # 若编号已见过（如前文有附件清单目录，后文又有附件正文抬头），原地补全名称而非重复添加
                if code_key in att_by_code:
                    existing_att = att_by_code[code_key]
                    if not existing_att["name"] and clean_name:
                        existing_att["name"] = clean_name
                        existing_att["full_title"] = full_title
                        existing_att["_node"]["title"] = full_title
                        existing_att["_node"]["chapter_type"] = _classify_format_item_type(
                            full_title, is_attachment=True
                        )
                    continue

                ctype = _classify_format_item_type(full_title, is_attachment=True)
                node: dict[str, Any] = {
                    "title": full_title,
                    "attachment_code": raw_code,
                    "is_attachment": True,
                    "format_locked": True,
                    "chapter_type": ctype,
                    "children": [],
                }
                if current_volume is not None:
                    current_volume["children"].append(node)
                    vol_name = current_volume["title"]
                else:
                    tree.append(node)
                    vol_name = ""

                num_val = _parse_cn_or_arabic_num(code_key[1].split("-")[0])
                att_rec = {
                    "code": raw_code,
                    "code_key": f"{code_key[0]}:{code_key[1]}",
                    "num": num_val,
                    "name": clean_name,
                    "full_title": full_title,
                    "volume": vol_name,
                    "chapter_type": ctype,
                    "_node": node,
                }
                att_by_code[code_key] = att_rec
                attachments.append(att_rec)
                seen_titles.add(_norm_title_key(full_title))
                continue

        # 2) 识别分册/部分标题（如 第一部分 资格文件 / 一、商务技术文件 / 第三部分 价格文件）
        is_vol, vol_title = _is_volume_heading_line(st)
        if is_vol and vol_title:
            current_volume = _ensure_volume(vol_title)
            inside_attachment_body = False
            continue

        # 3) 识别普通编号目录条目（一、 / （一） / 1.）
        m_list = _LIST_ITEM_RE.match(st)
        if not m_list:
            continue

        cand = _clean_format_item_title(m_list.group(5))
        if not cand or len(cand) < 2 or len(cand) > 75:
            continue
        if _is_likely_prose_line(cand) or _META_INSTRUCTION_HEADING_RE.match(cand):
            continue

        is_cn_top_heading = bool(m_list.group(3))
        if has_explicit_attachments and inside_attachment_body:
            # 已进入标准附件正文内部：忽略函件/承诺书内的第1条/第2条正文条款；
            # 但遇到明确的顶层中文编号主干章（如“二、资格审查”“三、技术方案”）时恢复识别，绝不吞主章！
            looks_like_main_chapter = bool(
                is_cn_top_heading
                and len(cand) <= 30
                and (
                    has_cn_main_headings
                    or _NARRATIVE_PROPOSAL_RE.search(cand)
                    or any(k in cand for k in ("投标函", "资格", "商务", "报价", "价格", "技术", "方案", "实施", "售后", "服务"))
                )
            )
            if not looks_like_main_chapter:
                continue
            inside_attachment_body = False

        if is_cn_top_heading:
            has_cn_main_headings = True

        nk = _norm_title_key(cand)
        if not nk or nk in seen_titles:
            continue
        seen_titles.add(nk)
        ctype = _classify_format_item_type(cand, is_attachment=False)
        node = {
            "title": cand,
            "format_locked": True,
            "chapter_type": ctype,
            "children": [],
        }
        if current_volume is not None:
            current_volume["children"].append(node)
        else:
            tree.append(node)

    # 防误判兜底：若整段只出现 1 个疑似分册节点且同级已有普通平铺章节（如“一、投标函；二、资格证明文件；三、技术方案”），
    # 说明该项只是平铺目录中的普通章而非分册容器，应展平回顶层避免吞并后续平级章节
    if len(volumes) == 1 and len(tree) > 1:
        flattened_tree: list[dict[str, Any]] = []
        for nd in tree:
            if nd.get("is_volume"):
                promoted_children = list(nd.get("children") or [])
                plain_nd = dict(nd)
                plain_nd.pop("is_volume", None)
                plain_nd["children"] = []
                flattened_tree.append(plain_nd)
                flattened_tree.extend(promoted_children)
            else:
                flattened_tree.append(nd)
        tree = flattened_tree
        volumes = []

    # 同段融合：若无显式分册，但同段同时存在编号主干章节（含非纯表单章）与标准附件，
    # 将标准附件按语义收拢挂载到对应的资格/商务/报价主章下作为二级子节点，绝不平铺混排
    if not volumes and tree:
        main_nodes = [nd for nd in tree if not nd.get("is_attachment")]
        att_nodes = [nd for nd in tree if nd.get("is_attachment")]
        if len(main_nodes) >= 2 and att_nodes and not _is_form_only_format_tree(main_nodes):
            fused_tree = list(main_nodes)
            for att_nd in att_nodes:
                _mount_attachment_into_tree(fused_tree, att_nd)
            tree = fused_tree

    # 清除内部引用 _node
    clean_attachments = [
        {k: v for k, v in a.items() if k != "_node"}
        for a in attachments
    ]
    return {
        "tree": tree,
        "volumes": [v["title"] for v in volumes],
        "attachments": clean_attachments,
    }


def _collect_format_tree_titles(format_tree: list[dict[str, Any]]) -> list[str]:
    """按顺序提取 format_tree 中的必备目录标题列表（含分册及所有锁定子项/附件）。"""
    titles: list[str] = []
    seen: set[str] = set()
    for node in format_tree or []:
        t = str(node.get("title") or "").strip()
        if t and t not in seen:
            seen.add(t)
            titles.append(t)
        for ch in node.get("children") or []:
            ct = str(ch.get("title") or "").strip()
            if ct and ct not in seen:
                seen.add(ct)
                titles.append(ct)
    return titles


def _scan_single_doc_format_segments(
    clean_text: str,
    *,
    file_name: str = "",
    max_chars: int = 10000,
) -> tuple[list[tuple[str, list[str]]], list[str]]:
    """在单份文档边界内部扫描《投标文件组成/格式》与《评标办法》段落，严禁跨文件吞并后续附件。"""
    lines = clean_text.splitlines()
    n = len(lines)
    format_segments: list[tuple[str, list[str]]] = []
    eval_segments: list[str] = []
    used_ranges: list[tuple[int, int]] = []
    doc_is_non_bid_attach = bool(
        file_name
        and _NON_BID_FORMAT_LINE_RE.search(file_name)
        and not _EXPLICIT_BID_FORMAT_RE.search(file_name)
    )

    in_toc_section = False
    i = 0
    while i < n:
        line = lines[i].strip()
        if not line:
            i += 1
            continue

        # 跳过目录区与目录点线行
        if re.match(r"^(?:#{1,3}\s*)?目\s*录\s*$", line):
            in_toc_section = True
            i += 1
            continue
        if _TOC_LINE_RE.search(line):
            i += 1
            continue
        if in_toc_section:
            if _MAJOR_HEADING_RE.match(line) and not _TOC_LINE_RE.search(line) and not re.search(r"\s+\d{1,3}\s*$", line):
                in_toc_section = False
            else:
                i += 1
                continue

        if _FORMAT_ANCHOR_RE.search(line) and len(line) <= 100:
            is_format_anchor = bool(_FORMAT_ONLY_RE.search(line))
            # 防止采购需求附件/合同范本中的“附件格式”误触投标文件格式锚点
            if is_format_anchor and not _EXPLICIT_BID_FORMAT_RE.search(line):
                if doc_is_non_bid_attach or _NON_BID_FORMAT_LINE_RE.search(line):
                    i += 1
                    continue

            # 识别锚点标题的层级类型，用于准确判断章节结束边界
            anchor_chap_m = _CHAPTER_LEVEL_RE.match(line)
            anchor_unit = anchor_chap_m.group(2) if anchor_chap_m else ""
            anchor_list_m = _LIST_ITEM_RE.match(line)
            anchor_cn_num = (
                _parse_cn_or_arabic_num(anchor_list_m.group(3))
                if (anchor_list_m and anchor_list_m.group(3))
                else None
            )

            # 在当前文档边界内使用超大扫描上限（150,000 字符），彻底覆盖 12~30+ 个附件但不越出文档边界
            scan_char_limit = 150000 if is_format_anchor else max_chars
            start = i
            j = i + 1
            chars = len(line) + 1
            seen_nested_cn_list = False
            while j < n and chars < scan_char_limit:
                nxt = lines[j].strip()
                if j > start + 1 and nxt:
                    if is_format_anchor:
                        # 遇到新的“第X章/第X篇”结束格式章；但“第一部分 资格文件”等分册标题不能打断格式章！
                        nxt_chap_m = _CHAPTER_LEVEL_RE.match(nxt)
                        if nxt_chap_m:
                            nxt_unit = nxt_chap_m.group(2)
                            is_vol_hdr, _ = _is_volume_heading_line(nxt)
                            if nxt_unit in ("章", "篇"):
                                break
                            if nxt_unit in ("部分", "册", "卷") and not is_vol_hdr:
                                # 只有非投标分册的新部分（如“第六部分 合同条款”）才结束
                                if anchor_unit in ("部分", "册", "卷", ""):
                                    break
                        elif re.match(r"^#{1,2}\s+\S", nxt):
                            is_vol_hdr, _ = _is_volume_heading_line(nxt)
                            if not is_vol_hdr and not _ATTACHMENT_ITEM_RE.match(nxt) and not _FORMAT_ONLY_RE.search(nxt):
                                break

                        # 锚点若为“三、投标文件的组成”，遇到同级下一条非分册须知（如“四、投标报价”）即结束；
                        # 若段内已展开嵌套中文序号子项（一、二、三、），仅在命中须知停用词时才断章，避免误截“四、技术方案”
                        if anchor_cn_num is not None:
                            nxt_lm = _LIST_ITEM_RE.match(nxt)
                            if nxt_lm and nxt_lm.group(3):
                                nxt_num = _parse_cn_or_arabic_num(nxt_lm.group(3))
                                if nxt_num == 1:
                                    seen_nested_cn_list = True
                                if nxt_num == anchor_cn_num + 1 and not _is_volume_heading_line(nxt)[0]:
                                    if _SIBLING_STOP_HEADINGS_RE.search(nxt_lm.group(5)) or (
                                        not seen_nested_cn_list and len(nxt_lm.group(5).strip()) <= 20
                                    ):
                                        break
                        if re.match(r"^\d+\.\d+\s+", nxt) and _SIBLING_STOP_HEADINGS_RE.search(nxt):
                            break

                        # 遇到非格式类锚点（如“评标办法/评分标准”）切段
                        if (
                            len(nxt) <= 60
                            and _FORMAT_ANCHOR_RE.search(nxt)
                            and not _FORMAT_ONLY_RE.search(nxt)
                            and not _LIST_ITEM_RE.match(nxt)
                            and not _ATTACHMENT_ITEM_RE.match(nxt)
                        ):
                            break
                    else:
                        if _MAJOR_HEADING_RE.match(nxt):
                            break
                        if len(nxt) <= 60 and _FORMAT_ANCHOR_RE.search(nxt) and not _LIST_ITEM_RE.match(nxt):
                            if bool(_FORMAT_ONLY_RE.search(nxt)) != is_format_anchor:
                                break
                chars += len(lines[j]) + 1
                j += 1

            if not any(s <= start < e for s, e in used_ranges):
                used_ranges.append((start, j))
                seg_lines = [ln for ln in lines[start:j] if not _TOC_LINE_RE.search(ln.strip())]
                seg_text = "\n".join(seg_lines)
                if is_format_anchor:
                    format_segments.append((seg_text, seg_lines))
                else:
                    eval_segments.append(seg_text)
            i = j
            continue
        i += 1

    return format_segments, eval_segments


def extract_tender_format_spec(text: str, max_chars: int = 10000) -> dict[str, Any]:
    """锚点定位招标文件《投标/响应文件格式与组成》并完整提取分册层级、章节顺序及全部标准附件。

    核心升级：
    1. 先按 `parse_multi_doc_corpus` 隔离各文档边界，严禁跨文件吞并后续《采购需求附件》《合同附件》；
    2. 严格区分“完整投标文件组成主章”与“纯表单样表清单（附件1~N）”，完整组成段优先级高于纯表单附件段；
    3. 同时识别到组成主章与表单样表时，将附件按语义挂载到对应资格/商务/报价主章下作为二级子节点。
    """
    empty: dict[str, Any] = {
        "has_strict_format": False,
        "is_form_only_spec": False,
        "is_complete_spec": False,
        "format_section": "",
        "required_chapters": [],
        "required_attachments": [],
        "format_tree": [],
        "volumes": [],
    }
    if not text:
        return empty

    from core.doc_engine.tender_locator import parse_multi_doc_corpus

    parsed_docs = parse_multi_doc_corpus(text)
    if not parsed_docs:
        return empty

    format_segments: list[tuple[str, list[str]]] = []
    eval_segments: list[str] = []
    for doc_entry in parsed_docs:
        doc_clean = str(doc_entry.get("clean_text") or "")
        if not doc_clean.strip():
            continue
        doc_fmt_segs, doc_eval_segs = _scan_single_doc_format_segments(
            doc_clean,
            file_name=str(doc_entry.get("file_name") or ""),
            max_chars=max_chars,
        )
        format_segments.extend(doc_fmt_segs)
        eval_segments.extend(doc_eval_segs)

    # 解析所有格式段的结构并择优合并
    parsed_segments = [_parse_format_segment_structure(seg_lines) for _, seg_lines in format_segments]

    format_tree: list[dict[str, Any]] = []
    required_attachments: list[dict[str, Any]] = []
    volumes: list[str] = []

    if parsed_segments:
        # 严格区分“完整投标文件组成主章”与“纯表单样表清单”：
        # 完整分册 > 完整组成主章（含资格/商务 + 技术/实施/服务叙事章） > 含非表单章 > 纯表单附件清单
        def _seg_score(ps: dict[str, Any]) -> tuple[int, int, int, int]:
            info = _inspect_format_tree(ps["tree"])
            att_n = len(ps["attachments"])
            vol_n = len(ps["volumes"])
            node_n = sum(1 + len(nd.get("children") or []) for nd in ps["tree"])
            if vol_n >= 2 and att_n >= 2:
                tier = 4
            elif vol_n >= 2:
                tier = 3
            elif info["has_narrative"] and (info["has_biz_or_qual"] or len(ps["tree"]) >= 3):
                tier = 2
            elif not info["is_form_only"] and len(ps["tree"]) >= 3:
                tier = 1
            else:
                tier = 0
            prefer_composition = 1 if (tier == 2 and info["non_attachment_top_n"] >= 3) else 0
            return (tier, prefer_composition, att_n, node_n)

        best_idx = max(range(len(parsed_segments)), key=lambda idx_: _seg_score(parsed_segments[idx_]))
        best = parsed_segments[best_idx]
        format_tree = copy.deepcopy(best["tree"])
        required_attachments = list(best["attachments"])
        volumes = list(best["volumes"])

        best_is_flat_attachments_only = bool(
            format_tree and not volumes and all(nd.get("is_attachment") for nd in format_tree)
        )

        # 融合其他格式段中的标准附件：
        # 若主段为“投标文件组成主章/分册”，将附件按语义收拢挂载到对应资格/商务/报价主章（或分册）下，绝不平铺取代顶层主章！
        existing_att_keys = {a["code_key"] for a in required_attachments if a.get("code_key")}
        for idx_, ps in enumerate(parsed_segments):
            if idx_ == best_idx:
                continue
            if not volumes and len(ps["volumes"]) >= 2:
                volumes = list(ps["volumes"])
            for att in ps["attachments"]:
                ck = att.get("code_key")
                if ck and ck not in existing_att_keys:
                    existing_att_keys.add(ck)
                    required_attachments.append(att)
                    att_node = {
                        "title": att["full_title"],
                        "attachment_code": att["code"],
                        "is_attachment": True,
                        "format_locked": True,
                        "chapter_type": att["chapter_type"],
                        "children": [],
                    }
                    if best_is_flat_attachments_only or not format_tree:
                        format_tree.append(att_node)
                    else:
                        _mount_attachment_into_tree(format_tree, att_node)

    # 顶层必备章节/分册/附件列表（保留全称与顺序）
    required_chapters = _collect_format_tree_titles(format_tree)
    is_form_only_spec = _is_form_only_format_tree(format_tree)
    is_complete_spec = _is_complete_format_spec(format_tree)

    # 判断是否存在招标文件给定格式规范
    has_strict_format = bool(
        len(required_attachments) >= 2
        or len(volumes) >= 2
        or len(format_tree) >= 3
    )

    # 预算优先保障“投标文件格式/组成”段原文节选，剩余预算补充评标办法段
    ordered_parts: list[str] = []
    used_len = 0
    for seg_text in [s for s, _ in format_segments] + eval_segments:
        if not seg_text.strip():
            continue
        sep_cost = 6 if ordered_parts else 0
        remain = max_chars - used_len - sep_cost
        if remain <= 120:
            break
        piece = seg_text if len(seg_text) <= remain else seg_text[:remain]
        ordered_parts.append(piece)
        used_len += len(piece) + sep_cost

    return {
        "has_strict_format": has_strict_format,
        "is_form_only_spec": is_form_only_spec,
        "is_complete_spec": is_complete_spec,
        "format_section": "\n\n……\n\n".join(ordered_parts),
        "required_chapters": required_chapters,
        "required_attachments": required_attachments,
        "format_tree": format_tree,
        "volumes": volumes,
    }


def _extract_anchored_format_section(text: str, max_chars: int = 6000) -> tuple[str, list[str]]:
    """锚点正则定位“投标文件组成/构成/格式/评标办法/评分标准”整章并抽取必备组成目录顺序（向后兼容接口）。"""
    spec = extract_tender_format_spec(text, max_chars=max_chars)
    return spec["format_section"], spec["required_chapters"]


def _format_locked_tree_text(format_tree: list[dict[str, Any]], *, max_depth: int = 4) -> str:
    """将提取到的招标文件锁定分册/章节/附件树格式化为完整清单文本（支持 1~4 级，不截断 12+ 个附件）。"""
    if not format_tree:
        return ""
    lines: list[str] = []

    def _walk(nodes: list[Any], prefix_nums: list[int], depth: int) -> None:
        for idx, node in enumerate(nodes or [], start=1):
            if not isinstance(node, dict):
                continue
            title = str(node.get("title") or "").strip()
            if not title:
                continue
            cur_nums = [*prefix_nums, idx]
            num_str = f"{cur_nums[0]}." if depth == 1 else ".".join(str(n) for n in cur_nums)
            indent = "   " * (depth - 1)
            tags: list[str] = []
            if depth == 1 and node.get("is_volume"):
                tags.append("独立分册 is_volume=true")
            if node.get("chapter_type") == "form":
                tags.append("表单附件 chapter_type=form")
            tag_str = f" [{' | '.join(tags)}]" if tags else ""
            lines.append(f"{indent}{num_str} {title}{tag_str}")
            raw_children = node.get("children")
            if isinstance(raw_children, list) and raw_children and depth < max_depth:
                _walk(raw_children, cur_nums, depth + 1)

    _walk(format_tree, [], 1)
    return "\n".join(lines)


def build_outline_context(
    text: str,
    actx: dict[str, Any] | None = None,
    scoring_matrix: dict[str, Any] | None = None,
    *,
    feedback: str = "",
    available_docs: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """三路召回 + 范围定位构建大纲生成上下文（彻底替代 [:8000] 头部盲截）：
    ① 投标文件组成/格式/评标办法锚点整章 + 完整分册/章节/附件锁定骨架（has_strict_format / is_complete_spec / is_form_only_spec）；
    ② 全量 scoring_points（含 sp_id、分值、档位）；
    ③ 全量 ★/▲ 条款与废标资格红线；
    ④ 当用户传入 feedback（含指定文件/页码范围/章节或改大纲关键词）时，精准定位召回目标范围原文与层级标题。
    """
    from services.interpret.skills.key_points_skill import build_topic_context, scan_starred_lines

    actx = actx if isinstance(actx, dict) else {}
    clean_feedback = (feedback or "").strip()

    # ── 路 1：锚点格式/组成整章召回与严格格式规范提取 ──
    format_spec = extract_tender_format_spec(text, max_chars=10000)
    if not format_spec["has_strict_format"] and isinstance(actx.get("format_spec"), dict):
        fallback_spec = actx["format_spec"]
        if fallback_spec.get("has_strict_format"):
            fb_tree = list(fallback_spec.get("format_tree") or [])
            format_spec = {
                "has_strict_format": True,
                "is_form_only_spec": _is_form_only_format_tree(fb_tree),
                "is_complete_spec": _is_complete_format_spec(fb_tree),
                "format_section": format_spec["format_section"] or str(fallback_spec.get("format_section") or ""),
                "required_chapters": list(fallback_spec.get("required_chapters") or []),
                "required_attachments": list(fallback_spec.get("required_attachments") or []),
                "format_tree": fb_tree,
                "volumes": list(fallback_spec.get("volumes") or []),
            }

    format_section = format_spec["format_section"]
    required_chapters = format_spec["required_chapters"]
    required_attachments = format_spec["required_attachments"]
    format_tree = format_spec["format_tree"]
    volumes = format_spec["volumes"]
    has_strict_format = bool(format_spec["has_strict_format"])
    is_form_only_spec = bool(format_spec.get("is_form_only_spec", _is_form_only_format_tree(format_tree)))
    is_complete_spec = bool(format_spec.get("is_complete_spec", _is_complete_format_spec(format_tree)))

    # ── 路 4：用户指定文件/页码范围/章节指令精准定位与反馈关键词召回 ──
    scoped_context: dict[str, Any] = {
        "has_scope": False,
        "use_headings_as_outline": False,
        "directives": [],
        "matched": False,
        "summary_label": "",
        "scoped_text": "",
        "extracted_headings": [],
        "unmatched_hint": "",
    }
    feedback_tender_excerpt = ""
    if clean_feedback and text:
        eff_docs = available_docs
        if not eff_docs and isinstance(actx.get("document_structure"), dict):
            ds_files = actx["document_structure"].get("files")
            if isinstance(ds_files, list) and ds_files:
                eff_docs = ds_files
        eff_sections = actx.get("sections") if isinstance(actx.get("sections"), list) and actx.get("sections") else None
        if not eff_sections and isinstance(actx.get("document_structure"), dict):
            ds_secs = actx["document_structure"].get("sections")
            if isinstance(ds_secs, list) and ds_secs:
                eff_sections = ds_secs
        try:
            from core.doc_engine.tender_locator import extract_scoped_context

            scoped_context = extract_scoped_context(
                text,
                clean_feedback,
                available_docs=eff_docs,
                sections=eff_sections,
                max_chars=32000,
            )
        except Exception as e:
            logger.debug(f"[OutlineGenSkill] extract_scoped_context 跳过: {e}")

        if not scoped_context.get("matched"):
            try:
                from core.doc_engine.parsers.pdf_parser import strip_page_anchors
                from services.check.skills._passage_matcher import (
                    extract_query_keywords,
                    select_relevant_passages,
                )

                fb_kws = extract_query_keywords([clean_feedback], max_keywords=16)
                if fb_kws:
                    feedback_tender_excerpt = select_relevant_passages(
                        strip_page_anchors(text),
                        keywords=fb_kws,
                        budget=4500,
                        include_starred=False,
                    )
            except Exception as e:
                logger.debug(f"[OutlineGenSkill] feedback 关键词召回跳过: {e}")

    if not format_section and text:
        format_section = build_topic_context(
            text=text,
            keywords=["投标文件", "组成", "格式", "目录", "评标办法", "评分标准", "采购需求", "资格要求"],
            heading_keywords=["投标文件", "评标办法", "评分标准", "采购需求", "招标公告"],
            budget=6000,
            include_head_chars=2200,
            table_boost=True,
        )

    # ── 路 2：全量 scoring_points ──
    scoring_points: list[dict[str, Any]] = []
    raw_sps = actx.get("scoring_points")
    if isinstance(raw_sps, list) and raw_sps:
        for idx, sp in enumerate(raw_sps, start=1):
            if not isinstance(sp, dict):
                continue
            item = str(sp.get("item") or sp.get("name") or "").strip()
            if not item:
                continue
            scoring_points.append({
                "sp_id": str(sp.get("id") or f"SP-{idx:03d}"),
                "category": str(sp.get("category") or "未分类"),
                "item": item,
                "score": float(sp.get("score") or 0),
                "full_score_criteria": str(sp.get("full_score_criteria") or sp.get("criteria") or ""),
                "score_tiers": sp.get("score_tiers") if isinstance(sp.get("score_tiers"), list) else [],
                "suggested_section": str(sp.get("suggested_section") or sp.get("response_section") or ""),
                "clause_no": str(sp.get("clause_no") or ""),
            })
    elif isinstance(scoring_matrix, dict):
        rows = scoring_matrix.get("rows") or scoring_matrix.get("items") or []
        for idx, r in enumerate(rows, start=1):
            if not isinstance(r, dict):
                continue
            item = str(r.get("item") or r.get("name") or "").strip()
            if not item:
                continue
            scoring_points.append({
                "sp_id": str(r.get("id") or f"SP-{idx:03d}"),
                "category": str(r.get("category") or "未分类"),
                "item": item,
                "score": float(r.get("score") or 0),
                "full_score_criteria": str(r.get("criteria") or r.get("full_score_criteria") or ""),
                "score_tiers": r.get("score_tiers") if isinstance(r.get("score_tiers"), list) else [],
                "suggested_section": str(r.get("response_section") or r.get("suggested_section") or ""),
                "clause_no": str(r.get("clause_no") or ""),
            })

    sp_lines: list[str] = []
    for sp in scoring_points:
        tier_str = ""
        if sp["score_tiers"]:
            tier_str = "｜档位:" + "/".join(
                f"{t.get('level', '')}{t.get('range', '')}" for t in sp["score_tiers"][:4] if isinstance(t, dict)
            )
        crit = sp["full_score_criteria"][:80]
        sp_lines.append(
            f"- [{sp['sp_id']}] [{sp['category']}] {sp['item']} ({sp['score']:g}分)"
            + (f"｜{crit}" if crit else "")
            + tier_str
        )
    scoring_text = "\n".join(sp_lines)

    # ── 路 3：全量 ★/▲ 条款与废标资格红线 ──
    mandatory_reqs: list[dict[str, Any]] = []
    seen_req: set[str] = set()

    def _add_req(req_id: str, marker: str, clause_no: str, text_val: str, module: str = "") -> None:
        clean_t = str(text_val or "").strip()
        if not clean_t:
            return
        fp = re.sub(r"\s+", "", clean_t)[:50]
        if fp in seen_req:
            return
        seen_req.add(fp)
        mandatory_reqs.append({
            "req_id": req_id,
            "marker": marker,
            "clause_no": clause_no,
            "module": module,
            "requirement": clean_t,
        })

    for idx, mt in enumerate(actx.get("mandatory_technical") or [], start=1):
        if isinstance(mt, dict):
            _add_req(
                req_id=str(mt.get("id") or f"TP-{idx:03d}"),
                marker=str(mt.get("marker") or ""),
                clause_no=str(mt.get("clause_no") or ""),
                text_val=str(mt.get("requirement") or ""),
                module=str(mt.get("module") or ""),
            )

    for idx, dq in enumerate(actx.get("disqualification_clauses") or [], start=1):
        if isinstance(dq, dict):
            _add_req(
                req_id=str(dq.get("id") or f"DQ-{idx:03d}"),
                marker="红线",
                clause_no=str(dq.get("clause_no") or ""),
                text_val=str(dq.get("content") or dq.get("requirement") or ""),
                module=str(dq.get("category") or "资格废标"),
            )

    if not mandatory_reqs and text:
        for idx, hit in enumerate(scan_starred_lines(text, context_lines=0)[:50], start=1):
            _add_req(
                req_id=f"TP-{idx:03d}",
                marker=str(hit.get("marker") or ""),
                clause_no=str(hit.get("clause_no") or ""),
                text_val=str(hit.get("requirement") or ""),
                module=str(hit.get("module") or ""),
            )

    req_lines = [
        f"- [{r['req_id']}] {r['marker']} {r['clause_no']} {r['module']} {r['requirement'][:100]}".strip()
        for r in mandatory_reqs
    ]
    mandatory_text = "\n".join(req_lines)

    # 汇总三路文本
    summary_parts: list[str] = []
    if scoped_context.get("matched") and scoped_context.get("scoped_text"):
        summary_parts.append(
            f"【用户指定招标范围原文（{scoped_context.get('summary_label') or '目标范围'}，最高优先级）】\n"
            + str(scoped_context["scoped_text"])[:10000]
        )
    if format_tree and not (scoped_context.get("matched") and scoped_context.get("use_headings_as_outline")):
        if is_form_only_spec:
            summary_parts.append(
                "【招标文件标准表单样表清单（仅表单范本，须归拢保留至资格商务/报价章下，绝非整本标书唯一目录）】\n"
                + _format_locked_tree_text(format_tree)
            )
        else:
            summary_parts.append(
                "【法定必备投标文件组成与标准附件骨架（最高优先级，必须按原顺序与完整原名严格保留）】\n"
                + _format_locked_tree_text(format_tree)
            )
    elif required_chapters and not (scoped_context.get("matched") and scoped_context.get("use_headings_as_outline")):
        summary_parts.append(
            "【法定必备投标文件组成骨架（必须按顺序完整保留）】\n"
            + "\n".join(f"{i}. {t}" for i, t in enumerate(required_chapters, 1))
        )
    if format_section:
        summary_parts.append(f"【一、投标文件组成/格式与评标办法原文】\n{format_section}")
    if scoring_text:
        summary_parts.append(f"【二、全量评分细则（含 sp_id）】\n{scoring_text}")
    if mandatory_text:
        summary_parts.append(f"【三、全量 ★/▲ 实质性要求与废标资格红线（含 req_id）】\n{mandatory_text[:4000]}")

    return {
        "has_strict_format": has_strict_format,
        "is_form_only_spec": is_form_only_spec,
        "is_complete_spec": is_complete_spec,
        "format_section": format_section,
        "required_chapters": required_chapters,
        "required_attachments": required_attachments,
        "format_tree": format_tree,
        "volumes": volumes,
        "scoring_points": scoring_points,
        "scoring_text": scoring_text,
        "mandatory_reqs": mandatory_reqs,
        "mandatory_text": mandatory_text,
        "scoped_context": scoped_context,
        "feedback_tender_excerpt": feedback_tender_excerpt,
        "summary_text": "\n\n".join(summary_parts)[:18000],
    }


# ─────────────────────────────────────────────
# 节点归一化、校验与覆盖度计算
# ─────────────────────────────────────────────

def _fix_outline_node(
    node: dict,
    parent_id: str = "",
    seq: int = 0,
    level: int = 1,
    *,
    max_depth: int = 4,
) -> dict:
    """Fix and normalize a single outline node (levels 1~4) while preserving enriched and format-locked fields."""
    node_id = str(node.get("id", "")).strip()
    if not node_id or node_id in (" ", "null", "None"):
        node_id = f"{parent_id}.{seq}" if parent_id else str(seq)

    if parent_id:
        node_level = min(max(1, level), max_depth)
    else:
        try:
            node_level = int(node.get("level", level))
        except (ValueError, TypeError):
            node_level = level
        node_level = min(max(1, node_level), max_depth)

    title = str(node.get("title", "")).strip()
    title = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", "", title)
    if re.match(r"^[:\s]*null\s*$", title, re.IGNORECASE):
        title = ""
    title = re.sub(r"^:\s*", "", title)
    if not title:
        title = f"章节 {node_id}"

    children = node.get("children", [])
    if not isinstance(children, list):
        children = []

    fixed_children = []
    if node_level < max_depth:
        for i, child in enumerate(children):
            if isinstance(child, dict):
                fixed_children.append(
                    _fix_outline_node(child, node_id, i + 1, node_level + 1, max_depth=max_depth)
                )

    fixed: dict[str, Any] = {
        "id": node_id,
        "title": title,
        "level": node_level,
        "children": fixed_children,
    }
    if node.get("format_locked"):
        fixed["format_locked"] = True
    if node.get("is_volume"):
        fixed["is_volume"] = True
    if node.get("attachment_code"):
        fixed["attachment_code"] = str(node["attachment_code"]).strip()
    if isinstance(node.get("page_target"), (int, float)):
        fixed["page_target"] = node["page_target"]

    explicit_ctype = str(node.get("chapter_type") or "").strip().lower()
    if node_level == 1:
        ctype = explicit_ctype if explicit_ctype in _VALID_CHAPTER_TYPES else classify_chapter_type(title, node)
        fixed["chapter_type"] = ctype
        raw_tw = node.get("target_words")
        fixed["target_words"] = (
            int(raw_tw)
            if isinstance(raw_tw, (int, float)) and int(raw_tw) >= 500
            else estimate_chapter_target_words(title, fixed, ctype)
        )
        if isinstance(node.get("score_mapping"), list):
            fixed["score_mapping"] = list(node["score_mapping"])
        else:
            fixed["score_mapping"] = []
        if isinstance(node.get("req_mapping"), list):
            fixed["req_mapping"] = list(node["req_mapping"])
        else:
            fixed["req_mapping"] = []
    else:
        if explicit_ctype in _VALID_CHAPTER_TYPES:
            fixed["chapter_type"] = explicit_ctype
        if isinstance(node.get("score_mapping"), list) and node["score_mapping"]:
            fixed["score_mapping"] = list(node["score_mapping"])
        if isinstance(node.get("req_mapping"), list) and node["req_mapping"]:
            fixed["req_mapping"] = list(node["req_mapping"])

    if node.get("description"):
        fixed["description"] = str(node["description"]).strip()
    return fixed


def _fix_outline(data: dict) -> dict:
    """Fix and normalize the entire outline structure."""
    if not isinstance(data, dict):
        logger.warning(f"[OutlineGenSkill] _fix_outline: data不是dict, type={type(data)}")
        return {"chapters": []}

    chapters = data.get("chapters", [])
    if not isinstance(chapters, list):
        for key in ("sections", "items", "nodes", "outline"):
            alt = data.get(key)
            if isinstance(alt, list):
                chapters = alt
                break
        else:
            chapters = []

    fixed_chapters = []
    for i, chapter in enumerate(chapters):
        if isinstance(chapter, dict):
            fixed_chapters.append(_fix_outline_node(chapter, "", i + 1, 1))
        elif isinstance(chapter, str):
            fixed_chapters.append(_fix_outline_node({"title": chapter.strip() or f"章节 {i+1}"}, "", i + 1, 1))

    result: dict[str, Any] = {"chapters": fixed_chapters}
    score_mapping = data.get("score_mapping", {})
    if score_mapping and isinstance(score_mapping, dict):
        result["score_mapping"] = score_mapping
    return result


# ─────────────────────────────────────────────
# 招标文件给定格式确定性对齐校验、自动补齐与锁定
# ─────────────────────────────────────────────

def _norm_core_title_for_match(title: str) -> str:
    """剥离附件编号/分册编号与标点，提取用于等价比对的核心标题文本。"""
    _, after_att = _extract_attachment_code_from_title(title)
    core = re.sub(
        r"^(?:第[一二三四五六七八九十百零\d]+(?:部分|册|卷|章|篇|节)\s*|[一二三四五六七八九十]+[、.．]\s*|"
        r"（[一二三四五六七八九十\d]+）\s*|\([一二三四五六七八九十\d]+\)\s*|\d+(?:\.\d+)*[、.．\s]+)",
        "",
        after_att.strip(),
    ).strip()
    # 去掉尾部常见辅助标注“（格式）”/“(范本)”
    core = re.sub(r"[（(](?:格式|范本|样表|示例|参考格式|如适用)[）)]$", "", core).strip()
    return re.sub(r"[\s：:、.．\-—《》【】]+", "", core).lower()


def _has_distinct_conflict(title_a: str, title_b: str) -> bool:
    """检测两个标题是否命中互斥区分词对（防止商务偏离表误配技术偏离表、保密承诺书误配廉洁承诺书等）。"""
    a = str(title_a or "")
    b = str(title_b or "")
    for left, right in _DISTINCT_CONFLICT_PAIRS:
        a_has_l, a_has_r = left in a, right in a
        b_has_l, b_has_r = left in b, right in b
        if a_has_l and not a_has_r and b_has_r and not b_has_l:
            return True
        if a_has_r and not a_has_l and b_has_l and not b_has_r:
            return True
    return False


def _match_format_item(
    spec_item: dict[str, Any],
    candidates: list[dict[str, Any]],
    used_indices: set[int],
) -> int | None:
    """在候选 LLM 章节列表中为招标文件给定条目找到最可靠匹配索引（防错号漂移与互斥误配）。"""
    spec_title = str(spec_item.get("title") or "").strip()
    spec_code = str(spec_item.get("attachment_code") or "").strip()
    if not spec_code:
        spec_code, _ = _extract_attachment_code_from_title(spec_title)
    spec_code_key = _normalize_attachment_code_key(spec_code) if spec_code else None
    spec_core = _norm_core_title_for_match(spec_title)

    # 1) 编号一致且核心名称兼容（最高置信，防 LLM 漏掉前置附件后顺移编号导致张冠李戴）
    if spec_code_key is not None:
        for idx, cand in enumerate(candidates):
            if idx in used_indices or not isinstance(cand, dict):
                continue
            cand_title = str(cand.get("title") or "").strip()
            cand_code = str(cand.get("attachment_code") or "").strip()
            if not cand_code:
                cand_code, _ = _extract_attachment_code_from_title(cand_title)
            cand_code_key = _normalize_attachment_code_key(cand_code) if cand_code else None
            if cand_code_key == spec_code_key:
                cand_core = _norm_core_title_for_match(cand_title)
                if not spec_core or not cand_core:
                    return idx
                if _has_distinct_conflict(spec_core, cand_core):
                    continue
                if spec_core == cand_core or spec_core in cand_core or cand_core in spec_core:
                    return idx
                if _keyword_bigram_score(spec_core, cand_core) >= 4.0:
                    return idx

    # 2) 核心名称完全一致（即使 LLM 省略了“附件N”前缀或改错了编号，也能精准找回）
    if spec_core:
        for idx, cand in enumerate(candidates):
            if idx in used_indices or not isinstance(cand, dict):
                continue
            cand_title = str(cand.get("title") or "").strip()
            cand_core = _norm_core_title_for_match(cand_title)
            if cand_core and cand_core == spec_core:
                return idx

    # 3) 高置信语义/双字词组匹配（带互斥区分词拦截）
    best_idx: int | None = None
    best_score = 0.0
    query = spec_core or spec_title
    for idx, cand in enumerate(candidates):
        if idx in used_indices or not isinstance(cand, dict):
            continue
        cand_title = str(cand.get("title") or "").strip()
        cand_core = _norm_core_title_for_match(cand_title)
        if _has_distinct_conflict(spec_core or spec_title, cand_core or cand_title):
            continue
        sc = _keyword_bigram_score(query, cand_core or cand_title)
        if spec_core and cand_core and (spec_core in cand_core or cand_core in spec_core) and min(len(spec_core), len(cand_core)) >= 3:
            sc += 8.0
        if sc > best_score:
            best_score = sc
            best_idx = idx
    if best_idx is not None and best_score >= 9.0:
        return best_idx

    # 4) 兜底：编号完全一致且无互斥冲突（LLM 将附件标题大幅改写但保留原编号）
    if spec_code_key is not None:
        for idx, cand in enumerate(candidates):
            if idx in used_indices or not isinstance(cand, dict):
                continue
            cand_title = str(cand.get("title") or "").strip()
            cand_code, _ = _extract_attachment_code_from_title(cand_title)
            if cand_code and _normalize_attachment_code_key(cand_code) == spec_code_key:
                if not _has_distinct_conflict(spec_title, cand_title):
                    return idx

    return None


def _renumber_children(
    children: list[dict[str, Any]],
    parent_id: str,
    level: int,
    *,
    max_depth: int = 4,
) -> list[dict[str, Any]]:
    """递归规范子节点 id 与 level（支持 1~4 级），保留全部锁定与类型字段。"""
    out: list[dict[str, Any]] = []
    for idx, ch in enumerate(children or [], start=1):
        if not isinstance(ch, dict):
            continue
        cid = f"{parent_id}.{idx}"
        node = dict(ch)
        node["id"] = cid
        node["level"] = level
        sub = node.get("children") if isinstance(node.get("children"), list) else []
        node["children"] = (
            _renumber_children(sub, cid, level + 1, max_depth=max_depth)
            if level < max_depth
            else []
        )
        out.append(node)
    return out


def _align_top_chapters_to_format(
    top_chapters: list[dict[str, Any]],
    outline_ctx: dict[str, Any],
) -> list[dict[str, Any]]:
    """Step1 完成后立即按招标文件 format_tree 确定性对齐顶层章节/分册，避免 Step2 对改名/遗漏/无关章节浪费调用。

    区分两种情形：
    - 完整格式规范（含多分册或含 tech/impl/service 叙事主章）：严格按原序原名锁定顶层，剔除无关章；
    - 纯表单样表清单（全为 form/pricing/cover/index，无叙事主章）：强制 is_complete_spec=False，
      若顶层有 >=4 个零散纯表单且无分册，按类别归拢至“投标函及资格商务证明文件 / 报价文件”，
      同时完整保留 LLM 根据评分细则与采购需求生成的全部技术/实施/售后方案主章！
    """
    format_tree = outline_ctx.get("format_tree") or []
    if not outline_ctx.get("has_strict_format") or not format_tree:
        return top_chapters

    is_form_only_spec = bool(outline_ctx.get("is_form_only_spec", _is_form_only_format_tree(format_tree)))
    is_complete_spec = _is_complete_format_spec(format_tree)
    use_grouped_forms = is_form_only_spec and len(format_tree) >= 4
    effective_spec_tree = _group_pure_form_attachments(format_tree) if use_grouped_forms else format_tree

    valid_cands = [c for c in top_chapters if isinstance(c, dict)]
    used: set[int] = set()
    aligned: list[dict[str, Any]] = []

    for idx, spec in enumerate(effective_spec_tree, start=1):
        matched_idx = _match_format_item(spec, valid_cands, used)
        matched = valid_cands[matched_idx] if matched_idx is not None else None
        if matched_idx is not None:
            used.add(matched_idx)

        # 若该容器归拢了零散纯表单附件，标记 LLM 顶层重复平铺出的同附件为已使用，防重现平铺附件
        if use_grouped_forms and spec.get("children"):
            for sub_spec in spec.get("children") or []:
                dup_idx = _match_format_item(sub_spec, valid_cands, used)
                if dup_idx is not None:
                    used.add(dup_idx)

        ctype = str(spec.get("chapter_type") or "form")
        is_locked = bool(spec.get("format_locked", not use_grouped_forms))
        node: dict[str, Any] = {
            "id": str(idx),
            "title": str(spec["title"]),
            "level": 1,
            "chapter_type": ctype,
            "format_locked": is_locked,
            "description": str(matched.get("description") or "").strip() if matched else "",
            "score_mapping": list(matched.get("score_mapping") or []) if matched and isinstance(matched.get("score_mapping"), list) else [],
            "req_mapping": list(matched.get("req_mapping") or []) if matched and isinstance(matched.get("req_mapping"), list) else [],
            "target_words": matched.get("target_words") if matched else None,
            "_spec_children": list(spec.get("children") or []),
        }
        if spec.get("is_volume"):
            node["is_volume"] = True
        if spec.get("attachment_code"):
            node["attachment_code"] = str(spec["attachment_code"])
        aligned.append(node)

    # 非完整格式（极稀疏 <3 项或纯表单样表清单无技术/实施/售后叙事主章）：绝不删除 LLM 生成的核心方案主章！
    if not is_complete_spec:
        next_idx = len(aligned) + 1
        for idx, cand in enumerate(valid_cands):
            if idx in used:
                continue
            cand_copy = dict(cand)
            cand_copy["id"] = str(next_idx)
            aligned.append(cand_copy)
            next_idx += 1

    return aligned


def _align_and_lock_outline(
    outline: dict[str, Any],
    outline_ctx: dict[str, Any],
    *,
    feedback: str = "",
) -> dict[str, Any]:
    """招标文件给定格式的确定性对齐校验、顺序还原、遗漏自动补齐与 format_locked 标记。"""
    format_tree = outline_ctx.get("format_tree") or []
    has_strict_format = bool(outline_ctx.get("has_strict_format"))
    scoped_ctx = outline_ctx.get("scoped_context") if isinstance(outline_ctx.get("scoped_context"), dict) else {}
    if (
        not has_strict_format
        or not format_tree
        or (feedback or "").strip()
        or (scoped_ctx.get("matched") and scoped_ctx.get("use_headings_as_outline"))
    ):
        return outline

    is_form_only_spec = bool(outline_ctx.get("is_form_only_spec", _is_form_only_format_tree(format_tree)))
    is_complete_spec = _is_complete_format_spec(format_tree)
    use_grouped_forms = is_form_only_spec and len(format_tree) >= 4
    effective_spec_tree = _group_pure_form_attachments(format_tree) if use_grouped_forms else format_tree

    llm_chapters = [c for c in (outline.get("chapters") or []) if isinstance(c, dict)]

    # 构建扁平候选池（含顶层及二级子节点），即使 LLM 把分册打平或把附件放错分册也能找回其已生成的子节与映射
    global_pool: list[dict[str, Any]] = []
    for ch in llm_chapters:
        global_pool.append(ch)
        for sub in ch.get("children") or []:
            if isinstance(sub, dict):
                global_pool.append(sub)

    used_top: set[int] = set()
    used_pool: set[int] = set()
    aligned_chapters: list[dict[str, Any]] = []

    for top_idx, spec in enumerate(effective_spec_tree, start=1):
        matched_top_idx = _match_format_item(spec, llm_chapters, used_top)
        matched_top = llm_chapters[matched_top_idx] if matched_top_idx is not None else None
        if matched_top_idx is not None:
            used_top.add(matched_top_idx)
            # 同步标记 global_pool 中对应元素已使用
            for p_idx, p_node in enumerate(global_pool):
                if p_node is matched_top:
                    used_pool.add(p_idx)
                    break

        spec_title = str(spec["title"]).strip()
        spec_ctype = str(spec.get("chapter_type") or _classify_format_item_type(
            spec_title,
            is_volume=bool(spec.get("is_volume")),
            is_attachment=bool(spec.get("is_attachment")),
        ))
        spec_children = spec.get("children") or []
        top_id = str(top_idx)

        aligned_children: list[dict[str, Any]] = []
        if spec_children:
            # 先在匹配到的对应分册内查找子节，找不到再跨全树池找回（修复 LLM 打平分册或错放分册）
            local_cands = [
                c for c in (matched_top.get("children") or [])
                if isinstance(c, dict)
            ] if matched_top else []
            used_local: set[int] = set()

            for sub_idx, sub_spec in enumerate(spec_children, start=1):
                sub_id = f"{top_id}.{sub_idx}"
                sub_title = str(sub_spec["title"]).strip()
                sub_ctype = str(sub_spec.get("chapter_type") or _classify_format_item_type(
                    sub_title,
                    is_attachment=bool(sub_spec.get("is_attachment")),
                ))

                matched_sub: dict[str, Any] | None = None
                loc_m = _match_format_item(sub_spec, local_cands, used_local)
                if loc_m is not None:
                    used_local.add(loc_m)
                    matched_sub = local_cands[loc_m]
                    for p_idx, p_node in enumerate(global_pool):
                        if p_node is matched_sub:
                            used_pool.add(p_idx)
                            break
                else:
                    pool_m = _match_format_item(sub_spec, global_pool, used_pool)
                    if pool_m is not None:
                        used_pool.add(pool_m)
                        matched_sub = global_pool[pool_m]
                        # 若从顶层回收了被 LLM 平铺的纯表单附件，标记该顶层章已吸收，避免重复保留
                        if use_grouped_forms:
                            for t_idx, t_node in enumerate(llm_chapters):
                                if t_node is matched_sub:
                                    used_top.add(t_idx)
                                    break

                # 表单/报价/封面/索引等非叙事子节保持干净叶子节点；技术/实施/服务等叙事子节保留 LLM 生成的三级子目录
                sub_grandchildren: list[dict[str, Any]] = []
                if sub_ctype not in _LOCKED_NON_NARRATIVE_TYPES and matched_sub and isinstance(matched_sub.get("children"), list):
                    sub_grandchildren = _renumber_children(matched_sub["children"], sub_id, 3)

                child_node: dict[str, Any] = {
                    "id": sub_id,
                    "title": sub_title,
                    "level": 2,
                    "chapter_type": sub_ctype,
                    "format_locked": True,
                    "children": sub_grandchildren,
                }
                if sub_spec.get("attachment_code"):
                    child_node["attachment_code"] = str(sub_spec["attachment_code"])
                if matched_sub and matched_sub.get("description"):
                    child_node["description"] = str(matched_sub["description"]).strip()
                aligned_children.append(child_node)
        else:
            # 顶层为无预设子项的锁定章：表单/报价/封面/索引节点严禁塞入虚构子目录，叙事类章保留 LLM 生成的子目录
            if spec_ctype not in _LOCKED_NON_NARRATIVE_TYPES and matched_top and isinstance(matched_top.get("children"), list):
                aligned_children = _renumber_children(matched_top["children"], top_id, 2)

        top_locked = bool(spec.get("format_locked", not use_grouped_forms))
        raw_top: dict[str, Any] = {
            "id": top_id,
            "title": spec_title,
            "level": 1,
            "chapter_type": spec_ctype,
            "format_locked": top_locked,
            "children": aligned_children,
            "score_mapping": (
                list(matched_top.get("score_mapping") or [])
                if matched_top and isinstance(matched_top.get("score_mapping"), list)
                else []
            ),
            "req_mapping": (
                list(matched_top.get("req_mapping") or [])
                if matched_top and isinstance(matched_top.get("req_mapping"), list)
                else []
            ),
            "target_words": matched_top.get("target_words") if matched_top else None,
        }
        if spec.get("is_volume"):
            raw_top["is_volume"] = True
        if spec.get("attachment_code"):
            raw_top["attachment_code"] = str(spec["attachment_code"])
        if matched_top and matched_top.get("description"):
            raw_top["description"] = str(matched_top["description"]).strip()

        aligned_chapters.append(_fix_outline_node(raw_top, "", top_idx, 1))

    # 完整严格格式（含多分册或含叙事主章且 >=3 项）严禁保留无关章；
    # 纯表单样表清单（is_form_only_spec=True）或极稀疏（<3项）时，完整保留 LLM 生成的技术/实施/售后等核心主章！
    if not is_complete_spec:
        next_idx = len(aligned_chapters) + 1
        for idx, cand in enumerate(llm_chapters):
            if idx in used_top:
                continue
            aligned_chapters.append(_fix_outline_node(dict(cand), "", next_idx, 1))
            next_idx += 1

    result = dict(outline)
    result["chapters"] = aligned_chapters
    result["has_strict_format"] = bool(is_complete_spec)
    result["format_locked"] = bool(is_complete_spec)
    result["form_attachments_grouped"] = bool(use_grouped_forms)
    result["required_attachments_count"] = len(outline_ctx.get("required_attachments") or [])
    return result


def _collect_node_text(node: dict) -> str:
    parts = [str(node.get("title") or ""), str(node.get("description") or "")]
    for c in node.get("children") or []:
        if isinstance(c, dict):
            parts.append(_collect_node_text(c))
    return " ".join(p for p in parts if p)


def _collect_all_titles(chapters: list[dict[str, Any]]) -> list[str]:
    """收集大纲全部层级（一级与二三级）的标题，用于覆盖度校验。"""
    titles: list[str] = []
    for ch in chapters or []:
        if not isinstance(ch, dict):
            continue
        t = str(ch.get("title") or "").strip()
        if t:
            titles.append(t)
        children = ch.get("children")
        if isinstance(children, list) and children:
            titles.extend(_collect_all_titles(children))
    return titles


def _enrich_and_compute_coverage(
    outline: dict[str, Any],
    outline_ctx: dict[str, Any],
    mode: str,
) -> dict[str, Any]:
    """校验 LLM 填充的 sp_id/req_id，用双字词组+关键词算法兜底填充缺失映射，并计算 coverage。"""
    chapters = outline.get("chapters") or []
    scoring_points = outline_ctx.get("scoring_points") or []
    mandatory_reqs = outline_ctx.get("mandatory_reqs") or []
    required_chapters = outline_ctx.get("required_chapters") or []

    sp_by_id = {sp["sp_id"]: sp for sp in scoring_points}
    req_by_id = {r["req_id"]: r for r in mandatory_reqs}

    chapter_texts = {ch["id"]: _collect_node_text(ch) for ch in chapters if isinstance(ch, dict)}

    mapped_sp_ids: set[str] = set()
    mapped_req_ids: set[str] = set()
    legacy_score_map: dict[str, str] = {}

    # 1) 校验每个章节已有的 score_mapping / req_mapping（只接受真实存在的 ID）
    for ch in chapters:
        if not isinstance(ch, dict):
            continue
        existing_ctype = str(ch.get("chapter_type") or "").strip().lower()
        if ch.get("format_locked") and existing_ctype in _VALID_CHAPTER_TYPES:
            ch["chapter_type"] = existing_ctype
        else:
            ch["chapter_type"] = classify_chapter_type(ch.get("title", ""), ch)
        if not ch.get("target_words"):
            ch["target_words"] = estimate_chapter_target_words(ch.get("title", ""), ch, ch["chapter_type"])

        valid_sp_list: list[dict[str, Any]] = []
        seen_sp_local: set[str] = set()
        for entry in ch.get("score_mapping") or []:
            sp_id = ""
            if isinstance(entry, str):
                sp_id = entry.strip()
            elif isinstance(entry, dict):
                sp_id = str(entry.get("sp_id") or entry.get("id") or "").strip()
            if sp_id in sp_by_id and sp_id not in seen_sp_local:
                seen_sp_local.add(sp_id)
                sp_obj = sp_by_id[sp_id]
                valid_sp_list.append({"sp_id": sp_id, "score": sp_obj["score"]})
                mapped_sp_ids.add(sp_id)
                legacy_score_map[sp_obj["item"]] = ch["id"]
        ch["score_mapping"] = valid_sp_list

        valid_req_list: list[dict[str, Any]] = []
        seen_req_local: set[str] = set()
        for entry in ch.get("req_mapping") or []:
            req_id = ""
            if isinstance(entry, str):
                req_id = entry.strip()
            elif isinstance(entry, dict):
                req_id = str(entry.get("req_id") or entry.get("id") or "").strip()
            if req_id in req_by_id and req_id not in seen_req_local:
                seen_req_local.add(req_id)
                r_obj = req_by_id[req_id]
                valid_req_list.append({
                    "req_id": req_id,
                    "marker": r_obj["marker"],
                    "clause_no": r_obj["clause_no"],
                })
                mapped_req_ids.add(req_id)
        ch["req_mapping"] = valid_req_list

    # 2) 对未映射的 scoring_points 用高置信双字词组/关键词重合度兜底映射（>=6.0），低置信项保留在 unmapped_sp
    unmapped_sp: list[str] = []
    auto_mapped_sp: list[str] = []
    if chapters:
        for sp in scoring_points:
            sp_id = sp["sp_id"]
            if sp_id in mapped_sp_ids:
                continue
            query = f"{sp['item']} {sp.get('suggested_section', '')}".strip()
            best_ch: dict | None = None
            best_val = 0.0
            for ch in chapters:
                sc = _keyword_bigram_score(query, chapter_texts.get(ch["id"], ch["title"]))
                if sp.get("suggested_section"):
                    sc += _keyword_bigram_score(sp["suggested_section"], ch["title"]) * 1.2
                if sc > best_val:
                    best_val = sc
                    best_ch = ch
            if best_ch is not None and best_val >= 6.0:
                best_ch["score_mapping"].append({"sp_id": sp_id, "score": sp["score"], "auto": True})
                mapped_sp_ids.add(sp_id)
                auto_mapped_sp.append(sp_id)
                legacy_score_map[sp["item"]] = best_ch["id"]
            else:
                unmapped_sp.append(sp_id)
    else:
        unmapped_sp = [sp["sp_id"] for sp in scoring_points]

    # 3) 对未映射的 ★/▲ 与废标红线用高置信双字词组/关键词重合度兜底映射（>=6.0）；
    # 绝不把未映射 ★ 盲塞进偏离章抹平 unmapped_req，确保前端能真实告警缺失覆盖
    unmapped_req: list[str] = []
    auto_mapped_req: list[str] = []
    if chapters:
        for req in mandatory_reqs:
            req_id = req["req_id"]
            if req_id in mapped_req_ids:
                continue
            query = f"{req.get('module', '')} {req.get('requirement', '')[:80]}".strip()
            best_ch = None
            best_val = 0.0
            for ch in chapters:
                sc = _keyword_bigram_score(query, chapter_texts.get(ch["id"], ch["title"]))
                if sc > best_val:
                    best_val = sc
                    best_ch = ch
            if best_ch is not None and best_val >= 6.0:
                best_ch["req_mapping"].append({
                    "req_id": req_id,
                    "marker": req["marker"],
                    "clause_no": req["clause_no"],
                    "auto": True,
                })
                mapped_req_ids.add(req_id)
                auto_mapped_req.append(req_id)
            else:
                unmapped_req.append(req_id)
    else:
        unmapped_req = [r["req_id"] for r in mandatory_reqs]

    # 4) 检查法定必备组成骨架覆盖情况（支持单层及分册嵌套子项）
    all_titles = _collect_all_titles(chapters)
    all_titles_norm = {_norm_core_title_for_match(t) for t in all_titles if t}
    format_missing: list[str] = []
    for req_title in required_chapters:
        req_norm = _norm_core_title_for_match(req_title)
        matched = (
            req_title in all_titles
            or (bool(req_norm) and req_norm in all_titles_norm)
            or any(_keyword_bigram_score(req_title, t) >= 5.0 for t in all_titles)
        )
        if not matched:
            format_missing.append(req_title)

    # 未对应项的可读明细（条款号 / 要求摘要），供前端定位；unmapped_sp / unmapped_req 仍保留内部 ID 以兼容旧调用方
    sp_by_id = {sp["sp_id"]: sp for sp in scoring_points}
    req_by_id = {r["req_id"]: r for r in mandatory_reqs}
    unmapped_sp_items = [
        {
            "sp_id": sp_id,
            "item": str(sp_by_id.get(sp_id, {}).get("item") or ""),
            "score": sp_by_id.get(sp_id, {}).get("score"),
        }
        for sp_id in unmapped_sp
    ]
    unmapped_req_items = [
        {
            "req_id": req_id,
            "marker": str(req_by_id.get(req_id, {}).get("marker") or ""),
            "clause_no": str(req_by_id.get(req_id, {}).get("clause_no") or ""),
            "requirement": str(req_by_id.get(req_id, {}).get("requirement") or "")[:120],
        }
        for req_id in unmapped_req
    ]

    outline["score_mapping"] = legacy_score_map
    outline["coverage"] = {
        "unmapped_sp": unmapped_sp,
        "unmapped_req": unmapped_req,
        "unmapped_sp_items": unmapped_sp_items,
        "unmapped_req_items": unmapped_req_items,
        "format_missing": format_missing,
        "auto_mapped_sp": auto_mapped_sp,
        "auto_mapped_req": auto_mapped_req,
    }
    return outline


def compute_outline_coverage(
    chapters: list[dict[str, Any]],
    document_text: str = "",
    actx: dict[str, Any] | None = None,
    scoring_matrix: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """针对当前大纲章节列表无副作用地重算根节点 coverage（供 PUT /outline 保存时调用）。"""
    outline_ctx = build_outline_context(
        document_text or "",
        actx=actx if isinstance(actx, dict) else None,
        scoring_matrix=scoring_matrix if isinstance(scoring_matrix, dict) else None,
    )
    cloned_chapters = [
        _fix_outline_node(dict(ch), "", idx + 1, 1)
        for idx, ch in enumerate(chapters or [])
        if isinstance(ch, dict)
    ]
    enriched = _enrich_and_compute_coverage({"chapters": cloned_chapters}, outline_ctx, mode="aligned")
    return enriched.get("coverage", {"unmapped_sp": [], "unmapped_req": [], "format_missing": []})


def _validate_outline(outline: dict) -> str | None:
    """校验大纲结构完整性，返回错误信息或 None。"""
    chapters = outline.get("chapters", [])
    if not chapters:
        return "大纲章节为空"
    # 若已按招标文件给定格式锁定或按用户指定文件/页码标题构建，允许表单附件为叶子节点或遵循目标页真实章数
    if (
        outline.get("has_strict_format")
        or outline.get("scoped_outline_applied")
        or any(isinstance(c, dict) and c.get("format_locked") for c in chapters)
    ):
        return None
    if len(chapters) < 3:
        return f"一级目录数量过少({len(chapters)}个)，至少需要3个"
    chapters_with_children = sum(1 for c in chapters if c.get("children"))
    if chapters_with_children < len(chapters) * 0.5:
        return f"大部分一级目录缺少二级子目录({chapters_with_children}/{len(chapters)})"
    return None


# ─────────────────────────────────────────────
# 已有大纲摘要与章节匹配（供按意见重写大纲使用）
# ─────────────────────────────────────────────

_HEADING_PREFIX_RE = re.compile(
    r"^(?:第[一二三四五六七八九十百零\d]+[章部分节篇]\s*|[一二三四五六七八九十]+[、.．]\s*|\d+(?:\.\d+)*[、.．\s]+)"
)


def _strip_heading_prefix(title: str) -> str:
    cleaned = str(title or "").strip()
    return _HEADING_PREFIX_RE.sub("", cleaned).strip() or cleaned


def _normalize_current_outline_chapters(current_outline: Any) -> list[dict[str, Any]]:
    """将已有大纲（list[dict] 或 {chapters: [...]}）统一规范为一级章节 dict 列表。"""
    if isinstance(current_outline, dict):
        for key in ("chapters", "sections", "items", "nodes", "outline"):
            val = current_outline.get(key)
            if isinstance(val, list):
                return [x for x in val if isinstance(x, dict)]
        return []
    if isinstance(current_outline, list):
        return [x for x in current_outline if isinstance(x, dict)]
    return []


def _format_outline_summary(
    chapters: list[dict[str, Any]],
    max_chars: int = 4500,
    *,
    max_depth: int = 4,
) -> str:
    """将已有大纲树（1~4 级）格式化为紧凑可读的层级文本摘要，供 LLM 按意见定向重写。"""
    if not chapters:
        return ""
    lines: list[str] = []
    used = 0
    truncated = False

    def _append_line(line: str) -> bool:
        nonlocal used, truncated
        cost = len(line) + (1 if lines else 0)
        if used + cost > max_chars - 24:
            truncated = True
            return False
        lines.append(line)
        used += cost
        return True

    def _walk_children(nodes: list[Any], prefix_nums: list[int], depth: int) -> None:
        if truncated or depth > max_depth:
            return
        indent = "   " * (depth - 1)
        for idx, sub in enumerate(nodes or [], start=1):
            if not isinstance(sub, dict):
                continue
            sub_title = str(sub.get("title") or "").strip()
            if not sub_title:
                continue
            cur_nums = [*prefix_nums, idx]
            num_str = ".".join(str(n) for n in cur_nums)
            if not _append_line(f"{indent}{num_str} {sub_title}"):
                return
            sub_children = sub.get("children") if isinstance(sub.get("children"), list) else []
            if sub_children and depth < max_depth:
                _walk_children(sub_children, cur_nums, depth + 1)
                if truncated:
                    return

    for i, ch in enumerate(chapters, start=1):
        if not isinstance(ch, dict):
            continue
        title = str(ch.get("title") or f"章节 {i}").strip()
        meta_parts: list[str] = []
        ctype = str(ch.get("chapter_type") or "").strip()
        if ctype:
            meta_parts.append(ctype)
        raw_sp = ch.get("score_mapping")
        if isinstance(raw_sp, list) and raw_sp:
            sp_tags: list[str] = []
            for entry in raw_sp[:6]:
                if isinstance(entry, str) and entry.strip():
                    sp_tags.append(entry.strip())
                elif isinstance(entry, dict):
                    sid = str(entry.get("sp_id") or entry.get("id") or "").strip()
                    if sid:
                        sp_tags.append(sid)
            if sp_tags:
                meta_parts.append("评分:" + ",".join(sp_tags))
        meta_suffix = f" [{' | '.join(meta_parts)}]" if meta_parts else ""
        if not _append_line(f"{i}. {title}{meta_suffix}"):
            break

        children = ch.get("children") if isinstance(ch.get("children"), list) else []
        if children:
            _walk_children(children, [i], 2)
        if truncated:
            break

    if truncated:
        lines.append("...（其余目录略）")
    return "\n".join(lines)


def _find_matching_existing_chapter(
    new_title: str,
    existing_chapters: list[dict[str, Any]],
) -> dict[str, Any] | None:
    """按标题在已有大纲中定位与新一级章节最匹配的旧章（用于 Step2 延续合理子节）。"""
    if not new_title or not existing_chapters:
        return None
    norm_new = _strip_heading_prefix(new_title).lower()
    raw_new = new_title.strip().lower()

    for ch in existing_chapters:
        old_title = str(ch.get("title") or "").strip()
        if not old_title:
            continue
        if old_title.lower() == raw_new or _strip_heading_prefix(old_title).lower() == norm_new:
            return ch

    best_ch: dict[str, Any] | None = None
    best_score = 0.0
    for ch in existing_chapters:
        old_title = str(ch.get("title") or "").strip()
        if not old_title:
            continue
        sc = _keyword_bigram_score(norm_new, _strip_heading_prefix(old_title))
        if sc > best_score:
            best_score = sc
            best_ch = ch
    return best_ch if best_score >= 8.0 else None


def _format_single_chapter_suboutline(
    chapter: dict[str, Any],
    max_chars: int = 1200,
    *,
    max_depth: int = 4,
) -> str:
    """格式化单个已有章节的二/三/四级子目录摘要，供 Step2 参考。"""
    children = chapter.get("children") if isinstance(chapter.get("children"), list) else []
    if not children:
        return ""
    lines: list[str] = []
    used = 0
    stopped = False

    def _walk(nodes: list[Any], prefix_nums: list[int], depth: int) -> None:
        nonlocal used, stopped
        if stopped or depth > max_depth:
            return
        indent = "  " * (depth - 2)
        for idx, sub in enumerate(nodes or [], start=1):
            if not isinstance(sub, dict):
                continue
            sub_title = str(sub.get("title") or "").strip()
            if not sub_title:
                continue
            cur_nums = [*prefix_nums, idx]
            num_str = f"{cur_nums[0]}." if depth == 2 else ".".join(str(n) for n in cur_nums)
            line = f"{indent}- {num_str} {sub_title}"
            if used + len(line) + 1 > max_chars:
                stopped = True
                return
            lines.append(line)
            used += len(line) + 1
            sub_children = sub.get("children") if isinstance(sub.get("children"), list) else []
            if sub_children and depth < max_depth:
                _walk(sub_children, cur_nums, depth + 1)
                if stopped:
                    return

    _walk(children, [], 2)
    return "\n".join(lines)


# ─────────────────────────────────────────────
# Prompt 模板（保留 "一级目录" / "二三级子目录" 关键子串以兼容测试桩）
# ─────────────────────────────────────────────

def _format_scoped_outline_block(
    scoped_ctx: dict[str, Any] | None,
    *,
    max_text_chars: int = 16000,
    max_headings: int = 120,
) -> str:
    """将用户指定文件/页码/章节范围的召回原文与提取标题格式化为结构化提示块。"""
    if not isinstance(scoped_ctx, dict):
        return ""
    if not scoped_ctx.get("matched"):
        hint = str(scoped_ctx.get("unmatched_hint") or "").strip()
        return f"【用户指定招标范围未命中提示】\n{hint}" if (scoped_ctx.get("has_scope") and hint) else ""

    parts: list[str] = []
    summary_label = str(scoped_ctx.get("summary_label") or "目标范围").strip()
    headings = scoped_ctx.get("extracted_headings") or []
    if isinstance(headings, list) and headings:
        h_lines: list[str] = []
        for h in headings[:max_headings]:
            if not isinstance(h, dict):
                continue
            ht = str(h.get("title") or "").strip()
            if not ht:
                continue
            lvl = max(1, min(int(h.get("level") or 1), 4))
            indent = "  " * (lvl - 1)
            fn = str(h.get("file_name") or "").strip()
            pg = h.get("page")
            loc_parts = []
            if fn:
                loc_parts.append(f"《{fn}》")
            if pg is not None:
                loc_parts.append(f"第 {pg} 页")
            loc_suffix = f"（{''.join(loc_parts)}）" if loc_parts else ""
            h_lines.append(f"{indent}- [L{lvl}] {ht}{loc_suffix}")
        if h_lines:
            parts.append(
                f"【目标范围已提取的章节标题结构（{summary_label}，共 {len(h_lines)} 条）】\n"
                + "\n".join(h_lines)
            )

    scoped_text = str(scoped_ctx.get("scoped_text") or "").strip()
    if scoped_text:
        parts.append(
            f"【用户指定招标范围原文（{summary_label}，含页码标注）】\n"
            + scoped_text[:max_text_chars]
        )

    hint = str(scoped_ctx.get("unmatched_hint") or "").strip()
    if hint:
        parts.append(f"【范围匹配补充提示】{hint}")

    return "\n\n".join(parts)


def _build_strict_format_constraint_block(outline_ctx: dict[str, Any], *, top_only: bool = False) -> str:
    """构建招标文件给定格式约束提示块（严格区分完整标书组成锁定 vs 纯表单样表清单归拢）。"""
    format_tree = outline_ctx.get("format_tree") or []
    required_chapters = outline_ctx.get("required_chapters") or []
    has_strict_format = bool(outline_ctx.get("has_strict_format"))
    is_form_only_spec = bool(outline_ctx.get("is_form_only_spec", _is_form_only_format_tree(format_tree)))
    is_complete_spec = bool(outline_ctx.get("is_complete_spec", _is_complete_format_spec(format_tree)))

    if has_strict_format and format_tree and is_form_only_spec:
        body = _format_locked_tree_text(format_tree)
        return (
            "【重要约束——招标文件仅提供了标准表单样表清单（绝非整本标书唯一目录）】\n"
            "下方提取到的附件/样表全部为函件、报价表、授权书、偏离表等表单格式范本，未包含技术/实施/售后方案主章：\n"
            "1. 严禁将整本标书的一级目录退化为平铺的“附件一～附件N”！\n"
            "2. 请将下列标准表单按类别归拢至「投标函及资格商务证明文件」「报价文件」等必备商务/报价一级主章下（保留全部附件原名）；\n"
            "3. 同时必须根据评分细则与采购需求完整规划《总体技术方案》《项目实施方案》《售后服务方案》《技术参数响应偏离表》等核心方案一级主章，确保全量评分点与 ★/▲ 条款无遗漏。\n\n"
            f"【招标文件标准表单样表清单（共 {len(format_tree)} 项，须归类保留）】\n"
            f"{body}\n\n"
        )

    if has_strict_format and format_tree and is_complete_spec:
        if top_only:
            top_lines = []
            for idx, node in enumerate(format_tree, start=1):
                title = str(node.get("title") or "").strip()
                if not title:
                    continue
                tags: list[str] = []
                if node.get("is_volume"):
                    tags.append("独立分册 is_volume=true")
                if node.get("chapter_type") == "form":
                    tags.append("表单附件 chapter_type=form")
                tag_str = f" [{' | '.join(tags)}]" if tags else ""
                top_lines.append(f"  {idx}. {title}{tag_str}")
            body = "\n".join(top_lines)
        else:
            body = _format_locked_tree_text(format_tree)

        return (
            "【最高优先级硬约束——招标文件给定目录与附件格式严格锁定】\n"
            "招标文件已明确规定投标/响应文件的分册层级、章节顺序及标准附件清单，必须 100% 严格遵循：\n"
            "1. 必须逐字保留下方给定的分册名称、章节名称及全部附件编号与完整原名，严禁擅自改名、缩写或删减括号/冒号后缀；\n"
            "2. 必须严格按照下方给定顺序输出，严禁打乱、重排、合并或遗漏任何章节与附件；\n"
            "3. 严禁在锁定目录之外擅自增设招标文件未要求的无关一级章节；\n"
            "4. 所有锁定节点必须标记 \"format_locked\": true；表单/函件/承诺书/报价表/资格证明等标准附件节点必须标记 \"chapter_type\": \"form\"；\n"
            "5. 若给定了顶层分册结构（如资格文件/商务技术文件/价格文件），顶层一级目录必须严格按分册组织并标记 \"is_volume\": true；\n"
            "6. 请将评分项（score_mapping）与 ★/▲ 实质性条款（req_mapping）挂载到对应的锁定章节上，不得为此篡改目录名称或顺序。\n\n"
            f"【招标文件锁定目录与附件清单（共 {len(format_tree)} 个顶层项，全部完整列出）】\n"
            f"{body}\n\n"
        )

    if required_chapters:
        return (
            "【硬约束】招标文件已明确规定投标文件必备组成顺序，一级目录必须完整保留以下章节名称与顺序，不得遗漏：\n"
            + "\n".join(f"  {i}. {t}" for i, t in enumerate(required_chapters, 1))
            + "\n\n"
        )
    return ""


def _build_step1_messages(
    outline_ctx: dict[str, Any],
    mode: str,
    feedback: str = "",
    current_outline_summary: str = "",
) -> list[dict]:
    """构建 Step1 一级目录生成的消息列表（系统提示词保留 '一级目录'）。"""
    has_strict_format = bool(outline_ctx.get("has_strict_format"))
    format_tree = outline_ctx.get("format_tree") or []
    is_complete_spec = bool(outline_ctx.get("is_complete_spec", _is_complete_format_spec(format_tree)))
    is_form_only_spec = bool(outline_ctx.get("is_form_only_spec", _is_form_only_format_tree(format_tree)))
    scoped_ctx = outline_ctx.get("scoped_context") if isinstance(outline_ctx.get("scoped_context"), dict) else {}
    scoped_matched = bool(scoped_ctx.get("matched"))
    scoped_use_headings = bool(scoped_matched and scoped_ctx.get("use_headings_as_outline"))
    scoped_block = _format_scoped_outline_block(scoped_ctx, max_text_chars=16000)

    scoring_text = outline_ctx.get("scoring_text") or ""
    mandatory_text = outline_ctx.get("mandatory_text") or ""
    format_section = outline_ctx.get("format_section") or ""
    clean_feedback = (feedback or "").strip()
    clean_existing = (current_outline_summary or "").strip()

    strict_active = has_strict_format and is_complete_spec and not clean_feedback and not scoped_use_headings
    form_only_hint_active = has_strict_format and is_form_only_spec and not clean_feedback and not scoped_use_headings
    if scoped_use_headings:
        skeleton_rule = (
            "【最高优先级指令——严格按用户指定文件/页码范围的章节标题构建大纲】\n"
            "用户明确要求直接提取指定文件与页码/章节范围内的标题结构作为投标文件目录：\n"
            "1. 必须严格以用户消息中「目标范围已提取的章节标题结构」与「用户指定招标范围原文」中的顶层章节标题为核心主干，保持原标题语义与顺序；\n"
            "2. 严禁套用无关的通用模板或招标格式附件清单覆盖用户指定页码的标题结构；\n"
            "3. 若指定范围内存在多级标题，一级目录严格对应其中的顶层标题（其余子标题留待二级/三级/四级展开）。\n\n"
        )
    elif strict_active or form_only_hint_active:
        skeleton_rule = _build_strict_format_constraint_block(outline_ctx, top_only=False)
    else:
        required_chapters = outline_ctx.get("required_chapters") or []
        skeleton_rule = (
            "【参考】招标文件规定的必备组成目录（按用户要求调整时请兼顾完整性）：\n"
            + "\n".join(f"  {i}. {t}" for i, t in enumerate(required_chapters, 1))
            + "\n\n"
            if required_chapters
            else ""
        )

    feedback_rule = ""
    if clean_feedback:
        feedback_rule = (
            "\n\n【用户定制/修改指令（高优先级）】\n"
            "本次生成必须逐条严格落实用户的定制与修改要求：\n"
            "1. 若用户指定了某份招标文件及页码范围/章节的标题作为大纲，必须严格依据对应范围原文与标题结构构建目录；\n"
            "2. 必须逐条落实用户的增、删、改、合并、拆分、排序、结构侧重与篇幅权重调整要求；\n"
            "3. 若提供了已有目录基线，对用户未要求改动的原有合理章节尽量保持延续性；\n"
            "4. 在满足用户指令的同时，合理挂载评分项（score_mapping）与 ★/▲ 条款（req_mapping），仍严格按上述 JSON 格式输出完整一级目录。"
        )

    if strict_active:
        generic_count_rules = (
            "4. 严格按上述招标文件锁定清单的数量、名称和顺序输出一级目录，为每章标注 chapter_type（business|tech|impl|service|deviation|form）与 format_locked=true。\n"
            "5. 严禁擅自增删无关章节或更改标准附件原名。\n"
        )
        json_schema_hint = (
            '{"chapters": [{"title": "严格沿用招标文件原名", "chapter_type": "form", "format_locked": true, '
            '"is_volume": false, "description": "本章内容概述", "score_mapping": ["SP-001"], "req_mapping": ["TP-001"]}]}'
        )
    elif scoped_use_headings:
        generic_count_rules = (
            "4. 严格遵循指定范围原文中的顶层章节标题数量与顺序，为每章标注 chapter_type（business|tech|impl|service|deviation|form）。\n"
            "5. 保持原标题准确完整，不要用“附件一~附件八”或无关套话章节替代目标页标题。\n"
        )
        json_schema_hint = (
            '{"chapters": [{"title": "严格提取自指定页码的章节标题", "chapter_type": "tech", "description": "本章内容概述", '
            '"score_mapping": ["SP-001"], "req_mapping": ["TP-001"]}]}'
        )
    else:
        generic_count_rules = (
            "4. 一般包含8-15个一级章节，为每章标注 chapter_type（business|tech|impl|service|deviation|form）。\n"
            "5. 必须包含：投标函与资格商务文件、报价文件、技术方案、项目实施方案、售后服务方案等完整主干章节。\n"
        )
        json_schema_hint = (
            '{"chapters": [{"title": "章节标题", "chapter_type": "tech", "description": "本章内容概述", '
            '"score_mapping": ["SP-001"], "req_mapping": ["TP-001"]}]}'
        )

    if mode == "aligned" and scoring_text:
        system_msg = (
            "你是一个专业的标书编写专家。根据提供的招标文件三路召回上下文和评分标准，"
            "生成投标文件的一级目录结构。\n\n"
            + skeleton_rule
            + "要求：\n"
            "1. 一级目录名称要专业、准确，符合投标文件规范。\n"
            "2. 一级目录名称要严格与招标文件必备组成（或用户指定页码标题）和评分标准中的章节名称一致。\n"
            "3. 一级目录必须覆盖所有评分项（在每章 score_mapping 中填入对应 sp_id 数组）和全部 ★/▲ 实质性条款（在 req_mapping 中填入对应 req_id 数组）。\n"
            + generic_count_rules
            + "6. 返回标准 JSON 格式，只返回 JSON，不要输出任何其他内容。\n\n"
            "JSON 格式要求：\n"
            + json_schema_hint
            + feedback_rule
        )
        user_msgs: list[dict[str, str]] = []
        if scoped_block:
            user_msgs.append({"role": "user", "content": scoped_block})
        user_msgs.append({"role": "user", "content": f"招标文件组成与格式核心原文：\n{format_section[:8000]}"})
        user_msgs.append({"role": "user", "content": f"全量评分标准（含 sp_id）：\n{scoring_text[:5000]}"})
        if mandatory_text:
            user_msgs.append({"role": "user", "content": f"全量 ★/▲ 与废标红线（含 req_id）：\n{mandatory_text[:4000]}"})
        if clean_feedback:
            if clean_existing:
                user_msgs.append({
                    "role": "user",
                    "content": f"当前已有标书目录结构（请在此基线上按用户意见定向重写）：\n{clean_existing}",
                })
            user_msgs.append({
                "role": "user",
                "content": f"用户定制/修改要求（必须逐条严格落实）：\n{clean_feedback[:3000]}",
            })
            user_msgs.append({
                "role": "user",
                "content": "请结合以上招标文件要求、指定范围原文、评分标准、实质性条款与用户要求，输出完整一级目录结构（JSON）。",
            })
        else:
            user_msgs.append({"role": "user", "content": "请根据以上招标文件、评分标准与实质性要求，生成投标文件的一级目录结构。"})
    else:
        if strict_active:
            free_rules = (
                "1. 严格按上述招标文件锁定清单的数量、名称和顺序输出一级目录，严禁改名、重排、合并或增删无关章节。\n"
                "2. 为每章标注 chapter_type（business|tech|impl|service|deviation|form）与 format_locked=true。\n"
                "3. 返回标准 JSON 格式，只返回 JSON，不要输出任何其他内容。\n\n"
                "JSON 格式要求：\n"
                '{"chapters": [{"title": "严格沿用招标文件原名", "chapter_type": "form", "format_locked": true, "description": "本章内容概述"}]}'
            )
        elif scoped_use_headings:
            free_rules = (
                "1. 严格按用户指定文件/页码范围提取出的顶层章节标题与顺序输出一级目录。\n"
                "2. 为每章标注 chapter_type（business|tech|impl|service|deviation|form）。\n"
                "3. 返回标准 JSON 格式，只返回 JSON，不要输出任何其他内容。\n\n"
                "JSON 格式要求：\n"
                '{"chapters": [{"title": "指定页码的章节标题", "chapter_type": "tech", "description": "本章内容概述"}]}'
            )
        else:
            free_rules = (
                "1. 一级目录名称要专业、准确，符合投标文件规范。\n"
                "2. 一般包含8-15个一级章节，为每章标注 chapter_type（business|tech|impl|service|deviation|form）。\n"
                "3. 必须包含：投标函与资格审查、商务报价、技术方案、项目实施方案、售后服务方案等基本章节。\n"
                "4. 返回标准 JSON 格式，只返回 JSON，不要输出任何其他内容。\n\n"
                "JSON 格式要求：\n"
                '{"chapters": [{"title": "章节标题", "chapter_type": "tech", "description": "本章内容概述"}]}'
            )
        system_msg = (
            "你是一个专业的标书编写专家。根据提供的招标文件内容，"
            "生成投标文件的一级目录结构。\n\n"
            + skeleton_rule
            + "要求：\n"
            + free_rules
            + feedback_rule
        )
        user_msgs = []
        if scoped_block:
            user_msgs.append({"role": "user", "content": scoped_block})
        user_msgs.append(
            {"role": "user", "content": f"招标文件核心上下文：\n{outline_ctx.get('summary_text', '')[:10000]}"}
        )
        if clean_feedback:
            if clean_existing:
                user_msgs.append({
                    "role": "user",
                    "content": f"当前已有标书目录结构（请在此基线上按用户意见定向重写）：\n{clean_existing}",
                })
            user_msgs.append({
                "role": "user",
                "content": f"用户定制/修改要求（必须逐条严格落实）：\n{clean_feedback[:3000]}",
            })
            user_msgs.append({
                "role": "user",
                "content": "请结合以上招标文件内容、指定范围原文与用户要求，输出完整一级目录结构（JSON）。",
            })
        else:
            user_msgs.append({"role": "user", "content": "请根据以上招标文件内容，生成投标文件的一级目录结构。"})

    return [{"role": "system", "content": system_msg}] + user_msgs


def _select_chapter_step2_context(
    chapter: dict[str, Any],
    outline_ctx: dict[str, Any],
) -> str:
    """为 Step2 提取与当前一级章节直接相关的评分项、★/▲ 条款以及用户指定范围标题/原文。"""
    title = str(chapter.get("title") or "")
    desc = str(chapter.get("description") or "")
    ch_query = f"{title} {desc}".strip()

    sp_ids = set()
    for entry in chapter.get("score_mapping") or []:
        if isinstance(entry, str):
            sp_ids.add(entry.strip())
        elif isinstance(entry, dict):
            sp_ids.add(str(entry.get("sp_id") or entry.get("id") or "").strip())

    req_ids = set()
    for entry in chapter.get("req_mapping") or []:
        if isinstance(entry, str):
            req_ids.add(entry.strip())
        elif isinstance(entry, dict):
            req_ids.add(str(entry.get("req_id") or entry.get("id") or "").strip())

    chosen_sp: list[dict] = []
    for sp in outline_ctx.get("scoring_points") or []:
        if sp["sp_id"] in sp_ids:
            chosen_sp.append(sp)
    if not chosen_sp:
        scored = [
            (_keyword_bigram_score(f"{sp['item']} {sp.get('suggested_section', '')}", ch_query), sp)
            for sp in (outline_ctx.get("scoring_points") or [])
        ]
        scored = [x for x in scored if x[0] > 0]
        scored.sort(key=lambda x: -x[0])
        chosen_sp = [x[1] for x in scored[:6]]

    chosen_req: list[dict] = []
    for req in outline_ctx.get("mandatory_reqs") or []:
        if req["req_id"] in req_ids:
            chosen_req.append(req)
    if not chosen_req:
        scored_r = [
            (_keyword_bigram_score(f"{r.get('module', '')} {r.get('requirement', '')[:60]}", ch_query), r)
            for r in (outline_ctx.get("mandatory_reqs") or [])
        ]
        scored_r = [x for x in scored_r if x[0] > 0]
        scored_r.sort(key=lambda x: -x[0])
        chosen_req = [x[1] for x in scored_r[:6]]

    parts: list[str] = []
    scoped_ctx = outline_ctx.get("scoped_context") if isinstance(outline_ctx.get("scoped_context"), dict) else {}
    if scoped_ctx.get("matched"):
        scoped_block = _format_scoped_outline_block(scoped_ctx, max_text_chars=4000, max_headings=60)
        if scoped_block:
            parts.append(scoped_block)
    if chosen_sp:
        parts.append(
            "本章关联评分标准：\n"
            + "\n".join(
                f"- [{sp['sp_id']}] {sp['item']}({sp['score']:g}分)：{sp.get('full_score_criteria', '')[:100]}"
                for sp in chosen_sp
            )
        )
    if chosen_req:
        parts.append(
            "本章关联 ★/▲ 实质性要求：\n"
            + "\n".join(
                f"- [{r['req_id']}] {r.get('marker', '')} {r.get('requirement', '')[:100]}"
                for r in chosen_req
            )
        )
    max_len = 6500 if scoped_ctx.get("matched") else 2000
    return "\n\n".join(parts)[:max_len]


def _build_step2_messages(
    chapter_title: str,
    chapter_desc: str,
    chapter_context: str,
    feedback: str = "",
    existing_suboutline: str = "",
    locked_children: list[dict[str, Any]] | None = None,
    *,
    scoped_use_headings: bool = False,
) -> list[dict]:
    """构建 Step2 二三级子目录生成的消息列表（系统提示词保留 '二三级子目录'）。"""
    clean_feedback = (feedback or "").strip()
    clean_existing_sub = (existing_suboutline or "").strip()

    locked_rule = ""
    if locked_children and not clean_feedback and not scoped_use_headings:
        locked_lines = []
        for idx, lc in enumerate(locked_children, start=1):
            lt = str(lc.get("title") or "").strip()
            lct = str(lc.get("chapter_type") or "")
            if lt:
                suffix = " [表单附件，children 必须为空 []]" if lct in _LOCKED_NON_NARRATIVE_TYPES else " [可补充2-3个三级子节]"
                locked_lines.append(f"  {idx}. {lt}{suffix}")
        locked_rule = (
            "\n\n【最高优先级硬约束——本章二级子目录已由招标文件锁定】\n"
            "1. 二级目录必须 100% 严格按下方顺序与完整原名输出，严禁改名、重排、合并、遗漏或增设无关二级节：\n"
            + "\n".join(locked_lines)
            + "\n2. 标注为表单附件的二级节点，其 children 必须为空数组 []，严禁虚构三级子目录；"
            "仅在技术方案/实施方案/售后方案等叙事类二级节下补充 2-3 个三级子目录。"
        )

    feedback_rule = ""
    if clean_feedback:
        scoped_sub_tip = (
            "- 若用户指定了某文件/页码范围的标题作为大纲，请严格依据上下文「目标范围已提取的章节标题结构」和原文中属于本章的子标题完整展开二/三/四级目录（含 1.1.1.1 等四级细项），不得编造或遗漏原文子节；\n"
            if scoped_use_headings
            else ""
        )
        feedback_rule = (
            "\n\n【用户定制/修改指令（高优先级）】\n"
            "本次生成必须严格落实用户要求中涉及本章的所有指令：\n"
            + scoped_sub_tip
            + "- 若用户要求精简、缩减或取消深层子目录（如仅保留一二级目录），请严格遵从，可将二级节点的 children 置为空数组 []；\n"
            "- 若用户要求保留或展开四级细项（如 1.1.1.1），务必完整输出四级 children；\n"
            "- 若用户要求突出某类方案或增删特定子节，请在本章子目录中充分体现；\n"
            "- 对用户未要求改动的原有合理子节可适当保留延续性，同时确保覆盖本章关联的评分点与★要求。"
        )

    if locked_rule:
        system_msg = (
            "你是专业的标书目录规划专家。为指定一级章节生成二三级子目录（支持按需展开至四级细项）。\n"
            + locked_rule
            + "\n\n【输出格式】\n"
            "每个目录节点包含 title 与 children 字段，最大深度不超过4级（支持 1.1 → 1.1.1 → 1.1.1.1），只返回JSON，不要输出任何解释：\n"
            '{"children": [{"title": "严格沿用锁定二级标题", "children": []}]}'
        )
    else:
        system_msg = (
            "你是专业的标书目录规划专家。为指定一级章节生成二三级子目录（若招标原文或指定页码包含四级细项标题如 1.1.1.1，务必完整保留至第4级）。\n\n"
            "【严格规则】\n"
            "1. 默认生成3-5个二级目录，每个二级下2-3个三级目录；若遵循用户指定页码原文标题或招标要求存在更细子项，则严格按原文真实层级完整展开至2~4级，确保覆盖本章关联的评分点与★要求\n"
            "2. 每个目录节点包含title和children字段，不要添加description等冗余字段\n"
            "3. 最大目录深度不超过4级（一级章 → 二级节 → 三级小节 → 四级细项）\n"
            "4. 只返回JSON，不要输出任何解释\n\n"
            "【输出格式】\n"
            '{"children": [{"title": "二级标题", "children": [{"title": "三级标题", "children": [{"title": "四级细项标题（如有）"}]}]}]}'
            + feedback_rule
        )

    user_content = f"一级章节：{chapter_title}"
    if chapter_desc:
        user_content += f"\n说明：{chapter_desc[:120]}"

    user_msgs = [{"role": "user", "content": user_content}]
    if chapter_context:
        user_msgs.append({"role": "user", "content": chapter_context})
    if clean_feedback:
        if clean_existing_sub:
            user_msgs.append({
                "role": "user",
                "content": f"本章原有子目录参考：\n{clean_existing_sub}",
            })
        user_msgs.append({
            "role": "user",
            "content": f"用户全局要求/修改意见（凡涉及本章内容、层级或篇幅的要求必须严格落实）：\n{clean_feedback[:2000]}",
        })
        user_msgs.append({"role": "user", "content": "请结合本章关联要点与用户要求，生成子目录（JSON）。"})
    else:
        user_msgs.append({"role": "user", "content": "请生成该一级章节下的二三级子目录。"})

    return [{"role": "system", "content": system_msg}] + user_msgs


def _build_one_shot_messages(
    outline_ctx: dict[str, Any],
    mode: str,
    feedback: str = "",
    current_outline_summary: str = "",
) -> list[dict]:
    """构建一次性生成完整大纲的消息列表（保留 '一级目录' 关键词）。"""
    clean_feedback = (feedback or "").strip()
    clean_existing = (current_outline_summary or "").strip()
    has_strict_format = bool(outline_ctx.get("has_strict_format"))
    format_tree = outline_ctx.get("format_tree") or []
    is_complete_spec = bool(outline_ctx.get("is_complete_spec", _is_complete_format_spec(format_tree)))
    is_form_only_spec = bool(outline_ctx.get("is_form_only_spec", _is_form_only_format_tree(format_tree)))
    scoped_ctx = outline_ctx.get("scoped_context") if isinstance(outline_ctx.get("scoped_context"), dict) else {}
    scoped_matched = bool(scoped_ctx.get("matched"))
    scoped_use_headings = bool(scoped_matched and scoped_ctx.get("use_headings_as_outline"))
    scoped_block = _format_scoped_outline_block(scoped_ctx, max_text_chars=18000)

    strict_active = has_strict_format and is_complete_spec and not clean_feedback and not scoped_use_headings
    form_only_hint_active = has_strict_format and is_form_only_spec and not clean_feedback and not scoped_use_headings
    strict_block = _build_strict_format_constraint_block(outline_ctx, top_only=False) if (strict_active or form_only_hint_active) else ""

    feedback_rule = ""
    if clean_feedback:
        scoped_heading_rule = (
            "0. **最高优先级**：用户明确要求按指定文件与页码/章节范围内的标题构建大纲，必须严格依据下方「目标范围已提取的章节标题结构」与对应原文还原层级目录，不得套用无关通用目录或附件清单覆盖！\n"
            if scoped_use_headings
            else ""
        )
        feedback_rule = (
            "\n\n【用户定制/修改指令（高优先级）】\n"
            "本次必须逐条严格落实用户的定制与修改要求：\n"
            + scoped_heading_rule
            + "1. 必须逐条落实用户的增、删、改、合并、拆分章节、调整顺序或层级深度、突出特定业务侧重点等要求；\n"
            "2. 若用户要求精简或取消三级子目录，请严格遵从，不必强行凑满三级；\n"
            "3. 若有已有目录基线，对用户未要求改动的原有合理章节尽量保持延续性；\n"
            "4. 在满足用户要求的同时，合理挂载评分项（score_mapping）与 ★/▲ 条款（req_mapping）。"
        )

    if strict_active:
        system_msg = (
            "你是具有十年经验的资深投标文件目录规划专家。"
            "请根据招标文件内容生成完整的一级目录与子目录大纲。\n\n"
            + strict_block
            + "要求：\n"
            "1. 严格遵循上述招标文件锁定的分册层级、章节顺序与全部标准附件原名，严禁擅自改名、重排、合并或增删无关章节。\n"
            "2. 表单附件节点标记 \"chapter_type\": \"form\" 且 \"format_locked\": true，children 置为空数组 []；仅对技术/实施/售后等叙事方案章节补充二三级子目录。\n"
            "3. 返回标准 JSON 格式，只返回 JSON，不要输出任何其他内容。\n\n"
            "JSON 格式要求：\n"
            '{"chapters": [{"id": "1", "title": "严格沿用招标文件原名", "level": 1, "chapter_type": "form", '
            '"format_locked": true, "score_mapping": ["SP-001"], "req_mapping": ["TP-001"], "children": []}]}'
        )
    else:
        system_msg = (
            "你是具有十年经验的资深投标文件目录规划专家。"
            "请根据招标文件内容生成完整的多级目录大纲（支持1~4级：一级章 → 二级节 → 三级小节 → 四级细项）。\n\n"
            + strict_block
            + "要求：\n"
            "1. 目录结构要全面覆盖投标文件的所有必要章节。\n"
            "2. 章节名称要专业、准确，符合投标文件规范。\n"
            "3. 一级目录8-15个，每个一级目录下3-5个二级节，每个二级节下2-3个三级小节（若遵循用户指定页码标题或招标原文含四级细项如 1.1.1.1，则严格按原文层级组织至第4级）。\n"
            "4. 必须包含：投标函与资格审查、商务报价、技术方案、项目实施方案、售后服务方案等基本章节。\n"
            "5. 返回标准 JSON 格式，只返回 JSON，不要输出任何其他内容。\n\n"
            "JSON 格式要求：\n"
            '{"chapters": [{"id": "1", "title": "章节标题", "level": 1, "chapter_type": "tech", '
            '"score_mapping": ["SP-001"], "req_mapping": ["TP-001"], '
            '"children": [{"id": "1.1", "title": "子标题", "level": 2, '
            '"children": [{"id": "1.1.1", "title": "小节标题", "level": 3, '
            '"children": [{"id": "1.1.1.1", "title": "四级细项标题（如有）", "level": 4, "children": []}]}]}]}]}'
            + feedback_rule
        )

    user_msgs: list[dict[str, str]] = []
    if scoped_block:
        user_msgs.append({"role": "user", "content": scoped_block})
    user_msgs.append({"role": "user", "content": f"招标文件三路召回上下文：\n{outline_ctx.get('summary_text', '')[:14000]}"})
    if clean_feedback:
        if clean_existing:
            user_msgs.append({
                "role": "user",
                "content": f"当前已有标书目录结构（请在此基线上按用户意见定向重写）：\n{clean_existing}",
            })
        user_msgs.append({
            "role": "user",
            "content": f"用户定制/修改要求（必须逐条严格落实）：\n{clean_feedback[:3000]}",
        })
        if mode == "aligned":
            user_msgs.append({"role": "user", "content": "请结合招标文件要求、指定范围原文、当前已有目录与用户要求，输出完整目录大纲（JSON），确保覆盖所有评分要点与★条款。"})
        else:
            user_msgs.append({"role": "user", "content": "请结合招标文件内容、指定范围原文与用户要求，输出完整目录大纲（JSON）。"})
    elif mode == "aligned":
        user_msgs.append({"role": "user", "content": "请生成完整的目录大纲，严格遵循招标文件给定格式并确保覆盖所有评分要点与★条款。"})
    else:
        user_msgs.append({"role": "user", "content": "请生成完整的目录大纲。"})

    return [{"role": "system", "content": system_msg}] + user_msgs


# ─────────────────────────────────────────────
# 增量大纲树编辑模式（保护用户手动成果与稳定 node_id）
# ─────────────────────────────────────────────

_POSITIONAL_ID_RE = re.compile(r"^\d+(?:\.\d+)*$")


def _clean_node_id_str(raw: Any) -> str:
    if raw is None:
        return ""
    s = str(raw).strip()
    if not s or s.lower() in ("null", "none", "undefined"):
        return ""
    return s


def _serialize_baseline_tree_for_edit(
    chapters: list[dict[str, Any]],
    *,
    level: int = 1,
    max_depth: int = 4,
) -> list[dict[str, Any]]:
    """将当前大纲基线（1~4 级）序列化为含完整 id/title/level/children 与元属性的 JSON 树，供增量编辑使用。"""
    out: list[dict[str, Any]] = []
    for node in chapters or []:
        if not isinstance(node, dict):
            continue
        item: dict[str, Any] = {
            "id": _clean_node_id_str(node.get("id")),
            "title": str(node.get("title") or "").strip() or "未命名章节",
            "level": level,
        }
        if node.get("chapter_type"):
            item["chapter_type"] = str(node["chapter_type"])
        if isinstance(node.get("score_mapping"), list) and node["score_mapping"]:
            item["score_mapping"] = copy.deepcopy(node["score_mapping"])
        if isinstance(node.get("req_mapping"), list) and node["req_mapping"]:
            item["req_mapping"] = copy.deepcopy(node["req_mapping"])
        if node.get("target_words") is not None:
            item["target_words"] = node["target_words"]
        if node.get("page_target") is not None:
            item["page_target"] = node["page_target"]
        if node.get("format_locked"):
            item["format_locked"] = True
        if node.get("is_volume"):
            item["is_volume"] = True
        if node.get("attachment_code"):
            item["attachment_code"] = str(node["attachment_code"])
        if node.get("description"):
            item["description"] = str(node["description"])
        raw_children = node.get("children")
        if isinstance(raw_children, list) and raw_children and level < max_depth:
            item["children"] = _serialize_baseline_tree_for_edit(
                raw_children, level=level + 1, max_depth=max_depth
            )
        else:
            item["children"] = []
        out.append(item)
    return out


def _build_incremental_edit_messages(
    outline_ctx: dict[str, Any],
    mode: str,
    *,
    feedback: str,
    baseline_chapters: list[dict[str, Any]],
) -> list[dict[str, str]]:
    """构造增量大纲树编辑提示词：强制保留未改动章节与子节的 id/title/children，并注入指定范围或关联招标原文。"""
    serialized = _serialize_baseline_tree_for_edit(baseline_chapters)
    pretty_json = json.dumps({"chapters": serialized}, ensure_ascii=False, indent=2)
    if len(pretty_json) > 16000:
        tree_json = json.dumps({"chapters": serialized}, ensure_ascii=False, separators=(",", ":"))
    else:
        tree_json = pretty_json

    scoped_ctx = outline_ctx.get("scoped_context") if isinstance(outline_ctx.get("scoped_context"), dict) else {}
    scoped_matched = bool(scoped_ctx.get("matched"))
    scoped_use_headings = bool(scoped_matched and scoped_ctx.get("use_headings_as_outline"))
    scoped_block = _format_scoped_outline_block(scoped_ctx, max_text_chars=14000)
    baseline_is_form_shell = _is_form_only_format_tree(baseline_chapters)

    if scoped_use_headings:
        shell_note = (
            "（检测到当前旧大纲仅为零散表单附件空壳，允许直接按用户指定页码范围的标题结构完整重建目录！）"
            if baseline_is_form_shell
            else ""
        )
        system_msg = (
            "你是资深标书目录编排与增量编辑专家。用户提供了当前标书大纲树，并明确要求**依据指定招标文件/页码范围的章节标题结构**构建或重建标书目录"
            + shell_note
            + "\n请严格遵守以下规则：\n"
            "1. **指定页码标题最高优先级**：必须严格依据下方「目标范围已提取的章节标题结构」与「用户指定招标范围原文」中的真实层级标题组织目录（保留原标题语义与顺序），不得凭空编造偏离原文的目录；\n"
            "2. **语义匹配节点尽量复用原 `id`**：若新目录中某章/节与当前旧大纲中的已有节点语义一致，保留其原始 `id` 以便保留已写正文；全新重建的节点可省略 `id`；\n"
            "3. 若用户同时要求保留部分既有非冲突章节（如投标函/报价等），按用户要求兼顾；最大层级深度不超过 4 级（支持一级章、二级节、三级小节、四级细项）；\n"
            "4. 仅输出合法 JSON 对象 `{\"chapters\": [...]}`，不附加任何 Markdown 代码块解释文字。"
        )
    else:
        system_msg = (
            "你是资深标书目录增量编辑专家。用户已手工整理好一版标书大纲树（包含稳定节点 id、层级 level、全部二/三/四级子节 children 与评分/条款映射）。\n"
            "请严格执行**最小化增量编辑**，绝对遵守以下铁律：\n"
            "1. **严格按意见定向修改**：只执行「用户修改意见」明确要求的增、删、改、移、升降级操作；若用户引用了招标文件指定页码、章节或条款内容，必须严格依据下方提供的招标原文精准落实，严禁凭空编造；\n"
            "2. **未涉及节点 100% 原样保留**：对用户未要求变动的任何一级章、二级节、三级小节、四级细项，必须原封不动保留其 `id`、`title`、`children`、`chapter_type`、`score_mapping`、`req_mapping`、`target_words`、`format_locked`、`is_volume`，严禁擅自重命名、删减、改写或重刷其子目录；\n"
            "3. **移动/升降级严保原 ID**：当用户要求把某节移动到另一章上方/下方/内部，或把小节升级为独立章节、把章节降级为子节时，必须完整保留被移动节点及其所有子孙节点的原始 `id` 与 `children`，仅将 `level` 调整为移动后的真实层级（1~4，最大深度不超过 4 级）；\n"
            "4. **仅新增节点可不填 id**：只有用户要求全新增加的节点才省略 `id`（或使用全新不冲突的 ID），绝不复用已有节点的 `id`；\n"
            "5. 仅输出合法 JSON 对象 `{\"chapters\": [...]}`，不附加任何 Markdown 代码块解释文字。"
        )

    user_parts: list[str] = [
        f"【当前大纲完整 JSON 树（基线，未涉及节点的 id/title/children 必须原封不动保留）】\n{tree_json}",
        f"【用户修改意见（必须逐条精准落实）】\n{feedback.strip()}",
    ]

    if scoped_block:
        user_parts.append(scoped_block)

    ref_parts: list[str] = []
    if not scoped_matched:
        fb_excerpt = str(outline_ctx.get("feedback_tender_excerpt") or "").strip()
        if fb_excerpt:
            ref_parts.append(f"与用户修改意见相关的招标文件原文摘录：\n{fb_excerpt[:3500]}")
        fmt_sec = str(outline_ctx.get("format_section") or "").strip()
        if fmt_sec:
            ref_parts.append(f"招标文件投标组成与格式原文参考：\n{fmt_sec[:3500]}")
    if outline_ctx.get("scoring_text"):
        ref_parts.append(f"评分细则参考（供新增章节映射 sp_id）：\n{str(outline_ctx['scoring_text'])[:2400]}")
    if outline_ctx.get("mandatory_text"):
        ref_parts.append(f"★/▲ 实质性要求参考（供新增章节映射 req_id）：\n{str(outline_ctx['mandatory_text'])[:1800]}")
    if ref_parts:
        user_parts.append("【招标上下文参考（供对齐原文、新增章节或补全映射时使用）】\n" + "\n\n".join(ref_parts))

    return [
        {"role": "system", "content": system_msg},
        {"role": "user", "content": "\n\n".join(user_parts)},
    ]


def _reconcile_incremental_outline(
    edited_chapters: list[Any],
    baseline_chapters: list[dict[str, Any]],
    *,
    max_depth: int = 4,
) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]]]:
    """后处理对齐增量编辑结果：按稳定 id（及唯一标题回退）恢复模型遗漏的未改动属性与节点 ID。

    返回 (reconciled_chapters, matched_baseline_by_id)。
    """
    baseline_by_id: dict[str, dict[str, Any]] = {}
    baseline_by_exact_title: dict[str, list[dict[str, Any]]] = {}
    baseline_by_core_title: dict[str, list[dict[str, Any]]] = {}
    used_ids: set[str] = set()

    def _index_baseline(nodes: list[Any]) -> None:
        for n in nodes or []:
            if not isinstance(n, dict):
                continue
            nid = _clean_node_id_str(n.get("id"))
            if nid:
                used_ids.add(nid)
                if nid not in baseline_by_id:
                    baseline_by_id[nid] = n
            title = str(n.get("title") or "").strip()
            if title:
                exact_k = title.lower()
                baseline_by_exact_title.setdefault(exact_k, []).append(n)
                core_k = _strip_heading_prefix(title).lower()
                if core_k:
                    baseline_by_core_title.setdefault(core_k, []).append(n)
            raw_children = n.get("children")
            if isinstance(raw_children, list) and raw_children:
                _index_baseline(raw_children)

    _index_baseline(baseline_chapters)

    # 先扫描编辑结果中所有显式保留的基线 id，避免标题回退抢占显式 id
    preclaimed_ids: set[str] = set()
    all_edited_titles_lower: set[str] = set()

    def _scan_edited(nodes: list[Any]) -> None:
        for n in nodes or []:
            if not isinstance(n, dict):
                continue
            nid = _clean_node_id_str(n.get("id"))
            if nid and nid in baseline_by_id:
                preclaimed_ids.add(nid)
            t = str(n.get("title") or "").strip().lower()
            if t:
                all_edited_titles_lower.add(t)
            raw_c = n.get("children")
            if isinstance(raw_c, list):
                _scan_edited(raw_c)

    _scan_edited(edited_chapters)

    claimed_ids: set[str] = set()
    assigned_ids: set[str] = set()
    matched_baseline_by_id: dict[str, dict[str, Any]] = {}

    def _alloc_new_id() -> str:
        while True:
            cand = f"node_{uuid4().hex[:12]}"
            if cand not in used_ids and cand not in assigned_ids:
                used_ids.add(cand)
                assigned_ids.add(cand)
                return cand

    def _match_baseline_node(raw_node: dict[str, Any]) -> dict[str, Any] | None:
        raw_id = _clean_node_id_str(raw_node.get("id"))
        if raw_id and raw_id in baseline_by_id and raw_id not in claimed_ids:
            return baseline_by_id[raw_id]
        # 若模型丢掉了原 ID 或输出了裸数字位置序号，按全局唯一标题回退找回原基线节点
        if not raw_id or raw_id not in baseline_by_id or _POSITIONAL_ID_RE.fullmatch(raw_id):
            title = str(raw_node.get("title") or "").strip()
            if title:
                exact_cands = [
                    c for c in baseline_by_exact_title.get(title.lower(), [])
                    if _clean_node_id_str(c.get("id")) not in preclaimed_ids
                    and _clean_node_id_str(c.get("id")) not in claimed_ids
                ]
                if len(exact_cands) == 1:
                    return exact_cands[0]
                core = _strip_heading_prefix(title).lower()
                core_cands = [
                    c for c in baseline_by_core_title.get(core, [])
                    if _clean_node_id_str(c.get("id")) not in preclaimed_ids
                    and _clean_node_id_str(c.get("id")) not in claimed_ids
                ]
                if len(core_cands) == 1:
                    return core_cands[0]
        return None

    def _clone_restored_subtree(node: dict[str, Any], level: int) -> dict[str, Any] | None:
        nid = _clean_node_id_str(node.get("id"))
        if nid and (nid in claimed_ids or nid in preclaimed_ids):
            return None
        if nid:
            claimed_ids.add(nid)
            assigned_ids.add(nid)
            matched_baseline_by_id[nid] = node
        else:
            nid = _alloc_new_id()
        restored = copy.deepcopy(node)
        restored["id"] = nid
        restored["level"] = min(level, max_depth)
        raw_children = restored.get("children")
        if isinstance(raw_children, list) and raw_children and level < max_depth:
            fixed_sub = []
            for ch in raw_children:
                if isinstance(ch, dict):
                    sub = _clone_restored_subtree(ch, level + 1)
                    if sub is not None:
                        fixed_sub.append(sub)
            restored["children"] = fixed_sub
        else:
            restored["children"] = []
        return restored

    def _reconcile_list(nodes: list[Any], level: int) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for idx, item in enumerate(nodes or []):
            if not isinstance(item, dict):
                continue
            matched = _match_baseline_node(item)
            raw_id = _clean_node_id_str(item.get("id"))
            if matched is not None:
                matched_id = _clean_node_id_str(matched.get("id"))
                if matched_id and matched_id not in assigned_ids:
                    nid = matched_id
                    claimed_ids.add(matched_id)
                elif raw_id and raw_id not in assigned_ids and not _POSITIONAL_ID_RE.fullmatch(raw_id):
                    nid = raw_id
                else:
                    nid = _alloc_new_id()
                matched_baseline_by_id[nid] = matched
            else:
                if raw_id and raw_id not in assigned_ids and raw_id not in used_ids and not _POSITIONAL_ID_RE.fullmatch(raw_id):
                    nid = raw_id
                else:
                    nid = _alloc_new_id()
            assigned_ids.add(nid)
            used_ids.add(nid)

            title = str(item.get("title") or (matched.get("title") if matched else "") or f"章节 {idx + 1}").strip()
            title = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", "", title)
            if not title:
                title = f"章节 {idx + 1}"

            node_out: dict[str, Any] = {
                "id": nid,
                "title": title,
                "level": min(level, max_depth),
                "children": [],
            }

            # 恢复被模型省略的元数据属性
            if matched is not None:
                for key in (
                    "chapter_type",
                    "target_words",
                    "page_target",
                    "format_locked",
                    "is_volume",
                    "attachment_code",
                    "description",
                ):
                    raw_val = item.get(key)
                    if raw_val is not None and raw_val != "":
                        node_out[key] = raw_val
                    elif matched.get(key) is not None and matched.get(key) != "":
                        node_out[key] = copy.deepcopy(matched[key])
                for list_key in ("score_mapping", "req_mapping"):
                    raw_list = item.get(list_key)
                    if isinstance(raw_list, list) and len(raw_list) > 0:
                        node_out[list_key] = copy.deepcopy(raw_list)
                    elif isinstance(matched.get(list_key), list) and len(matched[list_key]) > 0:
                        node_out[list_key] = copy.deepcopy(matched[list_key])
                    elif level == 1:
                        node_out[list_key] = []
            else:
                for key in (
                    "chapter_type",
                    "target_words",
                    "page_target",
                    "format_locked",
                    "is_volume",
                    "attachment_code",
                    "description",
                ):
                    raw_val = item.get(key)
                    if raw_val is not None and raw_val != "":
                        node_out[key] = raw_val
                for list_key in ("score_mapping", "req_mapping"):
                    raw_list = item.get(list_key)
                    if isinstance(raw_list, list):
                        node_out[list_key] = copy.deepcopy(raw_list)
                    elif level == 1:
                        node_out[list_key] = []

            if "children" in item and isinstance(item.get("children"), list):
                if level < max_depth:
                    node_out["children"] = _reconcile_list(item["children"], level + 1)
                else:
                    node_out["children"] = []
            elif matched is not None and isinstance(matched.get("children"), list) and matched["children"] and level < max_depth:
                # 若模型彻底省略了该未改动节点的 children 字段，自动找回未被移走的原子节
                restored_children = []
                for old_ch in matched["children"]:
                    if isinstance(old_ch, dict):
                        sub = _clone_restored_subtree(old_ch, level + 1)
                        if sub is not None:
                            restored_children.append(sub)
                node_out["children"] = restored_children

            if level == 1:
                explicit_ctype = str(node_out.get("chapter_type") or "").strip().lower()
                ctype = explicit_ctype if explicit_ctype in _VALID_CHAPTER_TYPES else classify_chapter_type(title, node_out)
                node_out["chapter_type"] = ctype
                raw_tw = node_out.get("target_words")
                if not (isinstance(raw_tw, (int, float)) and int(raw_tw) >= 500):
                    node_out["target_words"] = estimate_chapter_target_words(title, node_out, ctype)

            out.append(node_out)
        return out

    return _reconcile_list(edited_chapters, 1), matched_baseline_by_id


# ─────────────────────────────────────────────
# 主 Skill 类
# ─────────────────────────────────────────────

class OutlineGenSkill(Skill):
    name = "outline_gen"
    description = "大纲生成(三路召回+招标格式强约束锁定+分步模式+按意见增量编辑+映射校验与覆盖度计算)"
    category = "generate"
    version = "7.1.0"
    triggers = ["大纲", "目录", "提纲"]

    STEP2_MAX_TOKENS = 3072

    async def execute(self, ctx: SkillContext) -> SkillResult:
        mode = ctx.parameters.get("mode", "aligned")
        document_text = ctx.parameters.get("document_text", "")
        scoring_matrix = ctx.parameters.get("scoring_matrix", {})
        analysis_context = ctx.parameters.get("analysis_context")
        feedback = str(
            ctx.parameters.get("feedback")
            or ctx.parameters.get("revision_instruction")
            or ""
        ).strip()
        current_outline = ctx.parameters.get("current_outline")
        raw_available_docs = ctx.parameters.get("available_docs")
        available_docs = raw_available_docs if isinstance(raw_available_docs, list) else None

        # 若调用方未显式传 analysis_context 但传了 db+project_id，自动从 Analysis 加载
        if analysis_context is None and ctx.db is not None and ctx.project_id:
            try:
                from sqlalchemy import select
                from services.check.skills._passage_matcher import extract_analysis_context
                from services.models import Analysis

                ana = (
                    await ctx.db.execute(select(Analysis).where(Analysis.project_id == ctx.project_id))
                ).scalar_one_or_none()
                if ana is not None:
                    analysis_context = extract_analysis_context(ana)
            except Exception as e:
                logger.debug(f"[OutlineGenSkill] 自动读取 Analysis 跳过: {e}")

        # 若存在修改意见但未传入当前大纲基线，尝试从数据库读取项目当前已保存的大纲
        if feedback and not current_outline and ctx.db is not None and ctx.project_id:
            try:
                from sqlalchemy import select
                from services.models import Outline

                existing_ol = (
                    await ctx.db.execute(select(Outline).where(Outline.project_id == ctx.project_id))
                ).scalar_one_or_none()
                if existing_ol and existing_ol.tree:
                    current_outline = existing_ol.tree
            except Exception as e:
                logger.debug(f"[OutlineGenSkill] 自动读取已有大纲跳过: {e}")

        existing_chapters = _normalize_current_outline_chapters(current_outline) if feedback else []

        if not document_text and not existing_chapters:
            return SkillResult(success=False, error="招标文件内容为空")

        outline_ctx = build_outline_context(
            document_text,
            actx=analysis_context if isinstance(analysis_context, dict) else None,
            scoring_matrix=scoring_matrix if isinstance(scoring_matrix, dict) else None,
            feedback=feedback,
            available_docs=available_docs,
        )

        scoped_ctx = outline_ctx.get("scoped_context") if isinstance(outline_ctx.get("scoped_context"), dict) else {}
        logger.info(
            f"[OutlineGenSkill] mode={mode}, 文档长度={len(document_text)}字符, "
            f"has_strict_format={outline_ctx['has_strict_format']}, "
            f"is_complete_spec={outline_ctx.get('is_complete_spec')}, "
            f"is_form_only_spec={outline_ctx.get('is_form_only_spec')}, "
            f"volumes={len(outline_ctx['volumes'])}, "
            f"required_attachments={len(outline_ctx['required_attachments'])}, "
            f"required_chapters={len(outline_ctx['required_chapters'])}, "
            f"scoring_points={len(outline_ctx['scoring_points'])}, "
            f"mandatory_reqs={len(outline_ctx['mandatory_reqs'])}, "
            f"scoped_matched={bool(scoped_ctx.get('matched'))}, "
            f"use_headings_as_outline={bool(scoped_ctx.get('use_headings_as_outline'))}, "
            f"has_feedback={bool(feedback)}, baseline_chapters={len(existing_chapters)}"
        )

        # C1 核心路径：存在修改意见且存在当前大纲基线时，走增量大纲树编辑模式，严保手动成果与稳定 node_id
        # 若增量编辑发生非致命异常，回退分步/一次性生成并在返回前按 _reconcile_incremental_outline 复用稳定 node_id
        if feedback and existing_chapters:
            try:
                return await self._incremental_edit_outline(
                    ctx,
                    outline_ctx,
                    mode,
                    feedback=feedback,
                    existing_chapters=existing_chapters,
                )
            except Exception as inc_err:
                import asyncio
                from core.llm_gateway.gateway import is_fatal_llm_error

                if isinstance(inc_err, asyncio.CancelledError) or is_fatal_llm_error(inc_err):
                    raise
                logger.warning(
                    f"[OutlineGenSkill] 增量大纲编辑异常: {inc_err}，降级到分步/一次性生成并保留稳定 node_id"
                )

        try:
            result = await self._step_by_step_generate(
                ctx,
                outline_ctx,
                mode,
                feedback=feedback,
                existing_chapters=existing_chapters,
            )
            outline = result.data.get("outline", {})
            validation_error = _validate_outline(outline)
            if validation_error:
                logger.warning(
                    f"[OutlineGenSkill] 分步生成结果校验失败: {validation_error}，降级到一次性生成"
                )
                result = await self._one_shot_generate(
                    ctx,
                    outline_ctx,
                    mode,
                    feedback=feedback,
                    existing_chapters=existing_chapters,
                )
            return result
        except Exception as e:
            logger.warning(f"[OutlineGenSkill] 分步生成异常: {e}，降级到一次性生成")
            return await self._one_shot_generate(
                ctx,
                outline_ctx,
                mode,
                feedback=feedback,
                existing_chapters=existing_chapters,
            )

    async def _incremental_edit_outline(
        self,
        ctx: SkillContext,
        outline_ctx: dict[str, Any],
        mode: str,
        *,
        feedback: str,
        existing_chapters: list[dict[str, Any]],
    ) -> SkillResult:
        """增量大纲树编辑模式：将含稳定 ID 的完整 JSON 树传给 LLM，仅按意见局部改写并在后处理中保护未改动节点。"""
        t0 = time.monotonic()
        clean_feedback = (feedback or "").strip()
        logger.info(
            f"[OutlineGenSkill] 进入增量大纲树编辑模式: baseline_chapters={len(existing_chapters)}, "
            f"feedback_len={len(clean_feedback)}"
        )

        messages = _build_incremental_edit_messages(
            outline_ctx,
            mode,
            feedback=clean_feedback,
            baseline_chapters=existing_chapters,
        )
        llm_temp = _resolve_outline_temperature(ctx.llm, ctx.parameters.get("temperature"))
        call_kwargs: dict[str, Any] = {"messages": messages}
        if llm_temp is not None:
            call_kwargs["temperature"] = llm_temp

        raw_result = await ctx.llm.collect_json(**call_kwargs)
        raw_chapters: list[Any] = []
        if isinstance(raw_result, dict):
            for key in ("chapters", "sections", "items", "nodes", "outline"):
                val = raw_result.get(key)
                if isinstance(val, list):
                    raw_chapters = val
                    break
        elif isinstance(raw_result, list):
            raw_chapters = raw_result

        if not raw_chapters:
            return SkillResult(success=False, error="按意见修改大纲返回结果为空，请重试")

        reconciled_chapters, matched_baseline_by_id = _reconcile_incremental_outline(
            raw_chapters,
            existing_chapters,
        )
        if not reconciled_chapters:
            return SkillResult(success=False, error="按意见修改大纲解析失败，请重试")

        # 记录原保留的自定义 score_mapping / req_mapping / chapter_type（避免无评分矩阵时被 _enrich 清空）
        preserved_meta: dict[str, dict[str, Any]] = {}
        for ch in reconciled_chapters:
            cid = str(ch.get("id") or "")
            if cid:
                preserved_meta[cid] = {
                    "score_mapping": copy.deepcopy(ch.get("score_mapping") or []),
                    "req_mapping": copy.deepcopy(ch.get("req_mapping") or []),
                    "chapter_type": ch.get("chapter_type"),
                    "target_words": ch.get("target_words"),
                }

        enriched = _enrich_and_compute_coverage({"chapters": reconciled_chapters}, outline_ctx, mode)

        has_scoring_points = bool(outline_ctx.get("scoring_points"))
        has_mandatory_reqs = bool(outline_ctx.get("mandatory_reqs"))
        for ch in enriched.get("chapters") or []:
            if not isinstance(ch, dict):
                continue
            cid = str(ch.get("id") or "")
            meta = preserved_meta.get(cid)
            if not meta:
                continue
            if not has_scoring_points and not ch.get("score_mapping") and meta["score_mapping"]:
                ch["score_mapping"] = meta["score_mapping"]
            if not has_mandatory_reqs and not ch.get("req_mapping") and meta["req_mapping"]:
                ch["req_mapping"] = meta["req_mapping"]
            if cid in matched_baseline_by_id:
                orig_ctype = str(meta.get("chapter_type") or "").strip().lower()
                if orig_ctype in _VALID_CHAPTER_TYPES:
                    ch["chapter_type"] = orig_ctype
                if meta.get("target_words"):
                    ch["target_words"] = meta["target_words"]

        scoped_ctx = outline_ctx.get("scoped_context") if isinstance(outline_ctx.get("scoped_context"), dict) else {}
        scoped_warnings: list[str] = []
        if scoped_ctx.get("has_scope") and not scoped_ctx.get("matched") and scoped_ctx.get("unmatched_hint"):
            scoped_warnings.append(f"指定引用范围未命中：{scoped_ctx['unmatched_hint']}")
        if scoped_ctx.get("matched") and scoped_ctx.get("summary_label"):
            enriched["scoped_summary_label"] = str(scoped_ctx["summary_label"])

        logger.info(
            f"[OutlineGenSkill] 增量大纲编辑完成: chapters={len(enriched.get('chapters') or [])}, "
            f"matched_baseline_nodes={len(matched_baseline_by_id)}, 耗时={time.monotonic()-t0:.2f}s"
        )
        return SkillResult(
            success=True,
            data={
                "outline": enriched,
                "mode": mode,
                "rewritten": True,
                "incremental": True,
                **(
                    {"scoped_summary_label": str(scoped_ctx["summary_label"])}
                    if scoped_ctx.get("matched") and scoped_ctx.get("summary_label")
                    else {}
                ),
            },
            warnings=scoped_warnings,
        )

    async def _step_by_step_generate(
        self,
        ctx: SkillContext,
        outline_ctx: dict[str, Any],
        mode: str,
        *,
        feedback: str = "",
        existing_chapters: list[dict[str, Any]] | None = None,
    ) -> SkillResult:
        """分步生成大纲：先一级目录 → 格式锁定/表单归拢对齐 → 再按需生成二三级子目录 → 确定性校验补齐并计算覆盖度。"""
        t0 = time.monotonic()
        clean_feedback = (feedback or "").strip()
        scoped_ctx = outline_ctx.get("scoped_context") if isinstance(outline_ctx.get("scoped_context"), dict) else {}
        scoped_use_headings = bool(scoped_ctx.get("matched") and scoped_ctx.get("use_headings_as_outline"))
        format_tree = outline_ctx.get("format_tree") or []
        is_complete_spec = bool(outline_ctx.get("is_complete_spec", _is_complete_format_spec(format_tree)))
        align_active = bool(outline_ctx.get("has_strict_format")) and not clean_feedback and not scoped_use_headings
        strict_complete_active = align_active and is_complete_spec
        baseline_chapters = list(existing_chapters or []) if clean_feedback else []
        current_outline_summary = (
            _format_outline_summary(baseline_chapters) if clean_feedback and baseline_chapters else ""
        )

        # ── Step 1: 生成一级目录 ──
        messages = _build_step1_messages(
            outline_ctx,
            mode,
            feedback=clean_feedback,
            current_outline_summary=current_outline_summary,
        )
        logger.info(
            f"[OutlineGenSkill] Step1: 生成一级目录, mode={mode}, strict_complete={strict_complete_active}, "
            f"align_active={align_active}, scoped_use_headings={scoped_use_headings}, has_feedback={bool(clean_feedback)}"
        )

        llm_temp = _resolve_outline_temperature(ctx.llm, ctx.parameters.get("temperature"))
        step1_kwargs: dict[str, Any] = {"messages": messages}
        if llm_temp is not None:
            step1_kwargs["temperature"] = llm_temp
        step1_result = await ctx.llm.collect_json(**step1_kwargs)
        top_chapters = step1_result.get("chapters", []) if isinstance(step1_result, dict) else []
        if not isinstance(top_chapters, list) or not top_chapters:
            logger.warning("[OutlineGenSkill] Step1: 一级目录为空")
            raise ValueError("一级目录生成结果为空")

        if align_active:
            top_chapters = _align_top_chapters_to_format(top_chapters, outline_ctx)

        logger.info(
            f"[OutlineGenSkill] Step1完成: {len(top_chapters)}个一级目录, 耗时={time.monotonic()-t0:.1f}s"
        )

        # ── Step 2: 逐个一级目录按需生成二三级子目录 ──
        full_chapters: list[dict[str, Any]] = []
        for i, chapter in enumerate(top_chapters):
            if not isinstance(chapter, dict):
                continue
            chapter_title = str(chapter.get("title") or f"章节{i + 1}").strip()
            chapter_desc = str(chapter.get("description") or "").strip()
            spec_children = list(chapter.get("_spec_children") or [])
            is_locked_leaf_form = (
                align_active
                and bool(chapter.get("format_locked"))
                and not spec_children
                and not chapter.get("is_volume")
                and str(chapter.get("chapter_type") or "").lower() in _LOCKED_NON_NARRATIVE_TYPES
            )
            is_pure_form_volume = (
                align_active
                and bool(spec_children)
                and all(str(sc.get("chapter_type") or "").lower() in _LOCKED_NON_NARRATIVE_TYPES for sc in spec_children)
            )

            children: list[Any] = []
            if not is_locked_leaf_form and not is_pure_form_volume:
                ch_step2_ctx = _select_chapter_step2_context(chapter, outline_ctx)

                existing_suboutline = ""
                if clean_feedback and baseline_chapters:
                    matched_old = _find_matching_existing_chapter(chapter_title, baseline_chapters)
                    if matched_old is not None:
                        existing_suboutline = _format_single_chapter_suboutline(matched_old)

                child_messages = _build_step2_messages(
                    chapter_title,
                    chapter_desc,
                    ch_step2_ctx,
                    feedback=clean_feedback,
                    existing_suboutline=existing_suboutline,
                    locked_children=spec_children if (align_active and spec_children) else None,
                    scoped_use_headings=scoped_use_headings,
                )

                try:
                    step2_kwargs: dict[str, Any] = {
                        "messages": child_messages,
                        "max_tokens": self.STEP2_MAX_TOKENS,
                    }
                    if llm_temp is not None:
                        step2_kwargs["temperature"] = llm_temp
                    child_result = await ctx.llm.collect_json(**step2_kwargs)
                    raw_children = child_result.get("children", []) if isinstance(child_result, dict) else []
                    if isinstance(raw_children, list):
                        children = raw_children
                except Exception as e:
                    logger.warning(f"[OutlineGenSkill] Step2: '{chapter_title}' 子目录生成失败: {e}")
                    children = []

            def _normalize_step2_children(
                raw_nodes: list[Any],
                parent_id: str,
                level: int = 2,
                max_depth: int = 4,
            ) -> list[dict[str, Any]]:
                out_nodes: list[dict[str, Any]] = []
                for idx_c, raw_item in enumerate(raw_nodes or []):
                    if not isinstance(raw_item, dict):
                        continue
                    item_title = str(raw_item.get("title", "")).strip()
                    if not item_title:
                        continue
                    explicit_id = _clean_node_id_str(raw_item.get("id"))
                    node_id = explicit_id or f"{parent_id}.{idx_c + 1}"
                    raw_sub = raw_item.get("children", [])
                    if not isinstance(raw_sub, list):
                        raw_sub = []
                    nested_children = (
                        _normalize_step2_children(raw_sub, node_id, level + 1, max_depth)
                        if (raw_sub and level < max_depth)
                        else []
                    )
                    entry: dict[str, Any] = {
                        "id": node_id,
                        "title": item_title,
                        "level": level,
                        "children": nested_children,
                    }
                    if raw_item.get("chapter_type"):
                        entry["chapter_type"] = raw_item["chapter_type"]
                    if raw_item.get("format_locked"):
                        entry["format_locked"] = True
                    if isinstance(raw_item.get("score_mapping"), list) and raw_item["score_mapping"]:
                        entry["score_mapping"] = list(raw_item["score_mapping"])
                    if isinstance(raw_item.get("req_mapping"), list) and raw_item["req_mapping"]:
                        entry["req_mapping"] = list(raw_item["req_mapping"])
                    if isinstance(raw_item.get("page_target"), (int, float)):
                        entry["page_target"] = raw_item["page_target"]
                    if isinstance(raw_item.get("target_words"), (int, float)):
                        entry["target_words"] = raw_item["target_words"]
                    if raw_item.get("description"):
                        entry["description"] = str(raw_item["description"]).strip()
                    out_nodes.append(entry)
                return out_nodes

            top_node_id = _clean_node_id_str(chapter.get("id")) or str(i + 1)
            fixed_children = _normalize_step2_children(children, top_node_id, level=2, max_depth=4)

            raw_node: dict[str, Any] = {
                "id": top_node_id,
                "title": chapter_title,
                "level": 1,
                "chapter_type": chapter.get("chapter_type"),
                "description": chapter_desc,
                "score_mapping": chapter.get("score_mapping") if isinstance(chapter.get("score_mapping"), list) else [],
                "req_mapping": chapter.get("req_mapping") if isinstance(chapter.get("req_mapping"), list) else [],
                "target_words": chapter.get("target_words"),
                "children": fixed_children,
            }
            if chapter.get("format_locked"):
                raw_node["format_locked"] = True
            if chapter.get("is_volume"):
                raw_node["is_volume"] = True
            if chapter.get("attachment_code"):
                raw_node["attachment_code"] = chapter["attachment_code"]
            full_chapters.append(_fix_outline_node(raw_node, "", i + 1, 1))

        aligned = _align_and_lock_outline({"chapters": full_chapters}, outline_ctx, feedback=clean_feedback)
        if baseline_chapters:
            reconciled_chapters, _ = _reconcile_incremental_outline(
                aligned.get("chapters") or [],
                baseline_chapters,
            )
            aligned["chapters"] = reconciled_chapters
        if scoped_use_headings:
            aligned["scoped_outline_applied"] = True
            aligned["scoped_summary_label"] = str(scoped_ctx.get("summary_label") or "")
        elif scoped_ctx.get("matched") and scoped_ctx.get("summary_label"):
            aligned["scoped_summary_label"] = str(scoped_ctx["summary_label"])
        scoped_warnings: list[str] = []
        if scoped_ctx.get("has_scope") and not scoped_ctx.get("matched") and scoped_ctx.get("unmatched_hint"):
            scoped_warnings.append(f"指定引用范围未命中：{scoped_ctx['unmatched_hint']}")
        outline = _enrich_and_compute_coverage(aligned, outline_ctx, mode)
        return SkillResult(
            success=True,
            data={
                "outline": outline,
                "mode": mode,
                "rewritten": bool(clean_feedback and baseline_chapters),
                **(
                    {"scoped_summary_label": str(scoped_ctx["summary_label"])}
                    if scoped_ctx.get("matched") and scoped_ctx.get("summary_label")
                    else {}
                ),
            },
            warnings=scoped_warnings,
        )

    async def _one_shot_generate(
        self,
        ctx: SkillContext,
        outline_ctx: dict[str, Any],
        mode: str,
        *,
        feedback: str = "",
        existing_chapters: list[dict[str, Any]] | None = None,
    ) -> SkillResult:
        """一次性生成完整大纲（降级方案，同样执行招标格式确定性对齐锁定与基线稳定 ID 复用）。"""
        clean_feedback = (feedback or "").strip()
        scoped_ctx = outline_ctx.get("scoped_context") if isinstance(outline_ctx.get("scoped_context"), dict) else {}
        scoped_use_headings = bool(scoped_ctx.get("matched") and scoped_ctx.get("use_headings_as_outline"))
        baseline_chapters = list(existing_chapters or []) if clean_feedback else []
        current_outline_summary = (
            _format_outline_summary(baseline_chapters) if clean_feedback and baseline_chapters else ""
        )
        logger.info(
            f"[OutlineGenSkill] 使用一次性生成模式, strict={outline_ctx.get('has_strict_format')}, "
            f"is_complete_spec={outline_ctx.get('is_complete_spec')}, "
            f"scoped_use_headings={scoped_use_headings}, has_feedback={bool(clean_feedback)}"
        )
        messages = _build_one_shot_messages(
            outline_ctx,
            mode,
            feedback=clean_feedback,
            current_outline_summary=current_outline_summary,
        )
        llm_temp = _resolve_outline_temperature(ctx.llm, ctx.parameters.get("temperature"))
        os_kwargs: dict[str, Any] = {"messages": messages}
        if llm_temp is not None:
            os_kwargs["temperature"] = llm_temp
        result = await ctx.llm.collect_json(**os_kwargs)
        fixed = _fix_outline(result)
        aligned = _align_and_lock_outline(fixed, outline_ctx, feedback=clean_feedback)
        if baseline_chapters:
            reconciled_chapters, _ = _reconcile_incremental_outline(
                aligned.get("chapters") or [],
                baseline_chapters,
            )
            aligned["chapters"] = reconciled_chapters
        if scoped_use_headings:
            aligned["scoped_outline_applied"] = True
            aligned["scoped_summary_label"] = str(scoped_ctx.get("summary_label") or "")
        elif scoped_ctx.get("matched") and scoped_ctx.get("summary_label"):
            aligned["scoped_summary_label"] = str(scoped_ctx["summary_label"])
        scoped_warnings: list[str] = []
        if scoped_ctx.get("has_scope") and not scoped_ctx.get("matched") and scoped_ctx.get("unmatched_hint"):
            scoped_warnings.append(f"指定引用范围未命中：{scoped_ctx['unmatched_hint']}")
        enriched = _enrich_and_compute_coverage(aligned, outline_ctx, mode)
        return SkillResult(
            success=True,
            data={
                "outline": enriched,
                "mode": mode,
                "rewritten": bool(clean_feedback and baseline_chapters),
                **(
                    {"scoped_summary_label": str(scoped_ctx["summary_label"])}
                    if scoped_ctx.get("matched") and scoped_ctx.get("summary_label")
                    else {}
                ),
            },
            warnings=scoped_warnings,
        )
