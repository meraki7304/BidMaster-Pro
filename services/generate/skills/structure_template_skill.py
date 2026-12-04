from __future__ import annotations

import copy
import json
import logging
import re
from typing import Any

from core.skill_engine.base import Skill, SkillContext, SkillResult
from services.check.skills._passage_matcher import (
    _parse_explicit_score_value,
    extract_scoring_item_score,
    recover_scores_from_tender_text,
)

logger = logging.getLogger(__name__)


class _AliasAwareDict(dict):
    """支持别名查找但迭代与序列化仅暴露规范键的字典。"""

    def __init__(self, data: dict[str, Any], aliases: dict[str, str]):
        super().__init__(data)
        self._aliases = dict(aliases)

    def _resolve_key(self, key: Any) -> Any:
        if super().__contains__(key):
            return key
        if isinstance(key, str):
            stripped = key.strip()
            if super().__contains__(stripped):
                return stripped
            mapped = self._aliases.get(stripped) or self._aliases.get(stripped.lower())
            if mapped and super().__contains__(mapped):
                return mapped
        return key

    def __contains__(self, key: object) -> bool:
        resolved = self._resolve_key(key)
        return super().__contains__(resolved)

    def __getitem__(self, key: str) -> Any:
        resolved = self._resolve_key(key)
        return super().__getitem__(resolved)

    def get(self, key: str, default: Any = None) -> Any:
        resolved = self._resolve_key(key)
        if super().__contains__(resolved):
            return super().__getitem__(resolved)
        return default

    def __copy__(self) -> _AliasAwareDict:
        return _AliasAwareDict(dict(self), self._aliases)

    def __deepcopy__(self, memo: dict[int, Any]) -> _AliasAwareDict:
        return _AliasAwareDict(copy.deepcopy(dict(self), memo), copy.deepcopy(self._aliases, memo))


def _coerce_score(value: Any) -> float:
    """把分值安全转换为数字；兼容 "10"、"10分"、"10.5 分" 等字符串。"""
    if isinstance(value, bool):
        return 0.0
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, str):
        import re

        m = re.search(r"\d+(?:\.\d+)?", value)
        if m:
            return float(m.group())
    return 0.0


STRUCTURE_TYPE_ALIASES: dict[str, str] = {
    "military": "military",
    "部队采购": "military",
    "部队采购标书": "military",
    "军队采购": "military",
    "军队采购标书": "military",
    "部队标书": "military",
    "军队标书": "military",
    "三部分标书": "military",
    "投标函": "bid_letter",
    "资格审查": "qualification",
    "技术标": "technical",
    "商务标": "commercial",
    "售后服务": "service",
}


_RAW_BID_STRUCTURES: dict[str, dict[str, Any]] = {
    "bid_letter": {
        "name": "投标函",
        "sections": [
            {"id": "bl_1", "title": "投标函", "level": 1, "page_target": 2,
             "content_hint": "致招标人，明确投标意向、投标总价、工期承诺、质量承诺"},
            {"id": "bl_2", "title": "投标函附录", "level": 1, "page_target": 1,
             "content_hint": "关键承诺事项汇总表"},
            {"id": "bl_3", "title": "法定代表人身份证明", "level": 1, "page_target": 1,
             "content_hint": "法定代表人姓名、职务、身份证号"},
            {"id": "bl_4", "title": "授权委托书", "level": 1, "page_target": 1,
             "content_hint": "委托代理人信息、授权范围、授权期限"},
            {"id": "bl_5", "title": "投标保证金交纳凭证", "level": 1, "page_target": 1,
             "content_hint": "保证金金额、缴纳形式、到账时间"},
            {"id": "bl_6", "title": "承诺书", "level": 1, "page_target": 1,
             "content_hint": "无行贿犯罪承诺、无重大违法承诺、履约承诺"},
        ],
    },
    "qualification": {
        "name": "资格审查",
        "sections": [
            {"id": "qa_1", "title": "营业执照", "level": 1, "page_target": 1,
             "content_hint": "三证合一/五证合一营业执照扫描件"},
            {"id": "qa_2", "title": "资质证书", "level": 1, "page_target": 2,
             "content_hint": "行业资质等级证书、安全生产许可证等"},
            {"id": "qa_3", "title": "财务状况", "level": 1, "page_target": 3,
             "content_hint": "近三年审计报告、资产负债表、利润表、现金流量表"},
            {"id": "qa_4", "title": "类似业绩", "level": 1, "page_target": 5,
             "content_hint": "近三年类似项目合同、验收证明、业主评价"},
            {"id": "qa_5", "title": "项目团队", "level": 1, "page_target": 3,
             "content_hint": "项目经理资质、技术负责人、关键岗位人员证书"},
            {"id": "qa_6", "title": "企业信誉", "level": 1, "page_target": 1,
             "content_hint": "信用中国截图、无不良记录证明"},
            {"id": "qa_7", "title": "社保及纳税证明", "level": 1, "page_target": 2,
             "content_hint": "近半年社保缴纳凭证、纳税证明"},
        ],
    },
    "technical": {
        "name": "技术标",
        "sections": [
            {"id": "ts_1", "title": "项目理解与背景分析", "level": 1, "page_target": 5,
             "content_hint": "项目背景理解、需求分析、痛点识别"},
            {"id": "ts_1_1", "title": "项目背景", "level": 2, "page_target": 2},
            {"id": "ts_1_2", "title": "需求分析", "level": 2, "page_target": 2},
            {"id": "ts_1_3", "title": "痛点与挑战", "level": 2, "page_target": 1},
            {"id": "ts_2", "title": "总体技术方案", "level": 1, "page_target": 8,
             "content_hint": "技术路线、架构设计、关键技术"},
            {"id": "ts_2_1", "title": "技术路线", "level": 2, "page_target": 2},
            {"id": "ts_2_2", "title": "系统架构设计", "level": 2, "page_target": 3},
            {"id": "ts_2_3", "title": "关键技术方案", "level": 2, "page_target": 3},
            {"id": "ts_3", "title": "实施方案", "level": 1, "page_target": 6,
             "content_hint": "实施计划、里程碑、资源配置"},
            {"id": "ts_3_1", "title": "实施计划与里程碑", "level": 2, "page_target": 2},
            {"id": "ts_3_2", "title": "团队组织与职责", "level": 2, "page_target": 2},
            {"id": "ts_3_3", "title": "资源配置方案", "level": 2, "page_target": 2},
            {"id": "ts_4", "title": "质量保障方案", "level": 1, "page_target": 4,
             "content_hint": "质量管理体系、质量控制措施、测试方案"},
            {"id": "ts_5", "title": "安全管理方案", "level": 1, "page_target": 3,
             "content_hint": "安全管理体系、安全措施、应急预案"},
            {"id": "ts_6", "title": "进度保障方案", "level": 1, "page_target": 3,
             "content_hint": "进度控制措施、风险应对、赶工预案"},
            {"id": "ts_7", "title": "售后服务方案", "level": 1, "page_target": 4,
             "content_hint": "服务承诺、响应时间、培训计划"},
        ],
    },
    "commercial": {
        "name": "商务标",
        "sections": [
            {"id": "cb_1", "title": "投标报价汇总表", "level": 1, "page_target": 2,
             "content_hint": "总报价、分项报价汇总"},
            {"id": "cb_2", "title": "分项报价明细表", "level": 1, "page_target": 5,
             "content_hint": "人工费、材料费、机械费、管理费、利润、税金"},
            {"id": "cb_3", "title": "报价编制说明", "level": 1, "page_target": 2,
             "content_hint": "编制依据、取费标准、价格来源"},
            {"id": "cb_4", "title": "成本分析", "level": 1, "page_target": 3,
             "content_hint": "直接成本、间接成本、风险成本分析"},
            {"id": "cb_5", "title": "价格优惠与让利", "level": 1, "page_target": 1,
             "content_hint": "优惠条件、让利幅度"},
        ],
    },
    "service": {
        "name": "售后服务",
        "sections": [
            {"id": "sv_1", "title": "售后服务承诺", "level": 1, "page_target": 2,
             "content_hint": "服务期限、服务范围、响应时间承诺"},
            {"id": "sv_2", "title": "服务团队", "level": 1, "page_target": 2,
             "content_hint": "售后服务人员配置、资质、联系方式"},
            {"id": "sv_3", "title": "培训方案", "level": 1, "page_target": 3,
             "content_hint": "培训计划、培训内容、培训方式"},
            {"id": "sv_4", "title": "应急预案", "level": 1, "page_target": 2,
             "content_hint": "故障等级划分、响应流程、备用方案"},
            {"id": "sv_5", "title": "质保方案", "level": 1, "page_target": 2,
             "content_hint": "质保期、质保范围、质保金"},
            {"id": "sv_6", "title": "备品备件方案", "level": 1, "page_target": 1,
             "content_hint": "备件清单、库存策略、供应周期"},
        ],
    },
    "military": {
        "name": "部队采购标书（三部分）",
        "is_multi_volume": True,
        "recommended_format_template": "部队采购标书",
        "sections": [
            # 第一部分：资格文件
            {
                "id": "ml_1",
                "title": "资格文件",
                "level": 1,
                "is_volume": True,
                "volume_index": 1,
                "chapter_type": "business",
                "page_target": 12,
                "content_hint": "部队采购标书第一部分独立分册：主体资格、授权证明与保密廉洁诚信承诺文件",
            },
            {
                "id": "ml_1_1",
                "title": "资格文件封面",
                "level": 2,
                "chapter_type": "cover",
                "page_target": 1,
                "content_hint": "项目名称、项目编号、分册名称（资格文件）、供应商名称、日期",
            },
            {
                "id": "ml_1_2",
                "title": "资格审查索引表",
                "level": 2,
                "chapter_type": "index",
                "page_target": 1,
                "content_hint": "逐条对照资格审查条件的响应材料及对应页码索引表",
            },
            {
                "id": "ml_1_3",
                "title": "营业执照等基本资格证明",
                "level": 2,
                "chapter_type": "business",
                "page_target": 2,
                "content_hint": "营业执照副本、非外资独资或控股声明、财务审计报告、依法缴纳税收及社保记录",
            },
            {
                "id": "ml_1_4",
                "title": "法定代表人身份证明",
                "level": 2,
                "chapter_type": "form",
                "page_target": 1,
                "content_hint": "法定代表人姓名、性别、年龄、职务及身份证正反面扫描件",
            },
            {
                "id": "ml_1_5",
                "title": "法定代表人授权书",
                "level": 2,
                "chapter_type": "form",
                "page_target": 1,
                "content_hint": "委托代理人姓名、职务、授权权限、授权期限及身份证正反面扫描件",
            },
            {
                "id": "ml_1_6",
                "title": "保密承诺书",
                "level": 2,
                "chapter_type": "form",
                "page_target": 1,
                "content_hint": "严格遵守军队保密法规、不泄露项目涉密及敏感资料的书面承诺",
            },
            {
                "id": "ml_1_7",
                "title": "廉洁承诺书",
                "level": 2,
                "chapter_type": "form",
                "page_target": 1,
                "content_hint": "反商业贿赂、不围标串标、严守军队采购纪律的廉洁承诺",
            },
            {
                "id": "ml_1_8",
                "title": "军队采购供应商诚信承诺书",
                "level": 2,
                "chapter_type": "form",
                "page_target": 1,
                "content_hint": "承诺未被列入军队采购失信名单、政府采购严重违法失信记录及材料真实性承诺",
            },
            {
                "id": "ml_1_9",
                "title": "近三年无重大违法记录声明",
                "level": 2,
                "chapter_type": "form",
                "page_target": 1,
                "content_hint": "参加军队采购活动前3年内在经营活动中没有重大违法记录的书面声明",
            },
            {
                "id": "ml_1_10",
                "title": "其他资格证明文件",
                "level": 2,
                "chapter_type": "business",
                "page_target": 2,
                "content_hint": "特定行业资质证书、军工/涉密相关资质（如适用）、主要股东及关联关系声明等",
            },
            # 第二部分：商务技术文件
            {
                "id": "ml_2",
                "title": "商务技术文件",
                "level": 1,
                "is_volume": True,
                "volume_index": 2,
                "chapter_type": "tech",
                "page_target": 33,
                "content_hint": "部队采购标书第二部分独立分册：评标索引、商务技术偏离表、同类业绩与技术实施售后应急方案",
            },
            {
                "id": "ml_2_1",
                "title": "商务技术文件封面",
                "level": 2,
                "chapter_type": "cover",
                "page_target": 1,
                "content_hint": "项目名称、项目编号、分册名称（商务技术文件）、供应商名称、日期",
            },
            {
                "id": "ml_2_2",
                "title": "评标索引表",
                "level": 2,
                "chapter_type": "index",
                "page_target": 2,
                "content_hint": "逐项对照商务及技术评分细则的响应章节与页码索引表",
            },
            {
                "id": "ml_2_3",
                "title": "商务条款响应偏离表",
                "level": 2,
                "chapter_type": "deviation",
                "page_target": 2,
                "content_hint": "交货期、交货地点、付款方式、质保期、验收与违约责任等商务条款点对点偏离表",
            },
            {
                "id": "ml_2_4",
                "title": "同类项目业绩及证明",
                "level": 2,
                "chapter_type": "business",
                "page_target": 4,
                "content_hint": "近三年同类军队/政府项目业绩一览表、合同关键页及验收证明材料",
            },
            {
                "id": "ml_2_5",
                "title": "技术参数响应偏离表",
                "level": 2,
                "chapter_type": "deviation",
                "page_target": 4,
                "content_hint": "逐条对照招标文件全部★/▲及一般技术参数指标的点对点响应偏离表与佐证说明",
            },
            {
                "id": "ml_2_6",
                "title": "总体技术与实施方案",
                "level": 2,
                "chapter_type": "tech",
                "page_target": 10,
                "content_hint": "需求理解、总体技术架构/产品方案、项目组织实施计划、进度里程碑与验收方案",
            },
            {
                "id": "ml_2_7",
                "title": "质量保障与售后服务方案",
                "level": 2,
                "chapter_type": "service",
                "page_target": 5,
                "content_hint": "质量控制体系、检验检测措施、质保与维保承诺、SLA响应时限、备品备件与培训方案",
            },
            {
                "id": "ml_2_8",
                "title": "应急保障方案",
                "level": 2,
                "chapter_type": "service",
                "page_target": 3,
                "content_hint": "战备/突发任务紧急供货与故障抢修机制、应急备机与值守保障、风险处置预案",
            },
            {
                "id": "ml_2_9",
                "title": "其他商务技术文件",
                "level": 2,
                "chapter_type": "business",
                "page_target": 2,
                "content_hint": "产品检测报告、厂家授权书、体系认证证书及供应商认为需补充的其他商务技术材料",
            },
            # 第三部分：价格文件
            {
                "id": "ml_3",
                "title": "价格文件",
                "level": 1,
                "is_volume": True,
                "volume_index": 3,
                "chapter_type": "pricing",
                "page_target": 7,
                "content_hint": "部队采购标书第三部分独立分册：报价一览表、价格构成与分项报价明细及报价说明",
            },
            {
                "id": "ml_3_1",
                "title": "价格文件封面",
                "level": 2,
                "chapter_type": "cover",
                "page_target": 1,
                "content_hint": "项目名称、项目编号、分册名称（价格文件）、供应商名称、日期",
            },
            {
                "id": "ml_3_2",
                "title": "报价一览表",
                "level": 2,
                "chapter_type": "pricing",
                "page_target": 1,
                "content_hint": "含税总报价（大小写）、交货/服务期、交货地点、质保期及优惠承诺汇总表",
            },
            {
                "id": "ml_3_3",
                "title": "价格构成表/分项报价表",
                "level": 2,
                "chapter_type": "pricing",
                "page_target": 3,
                "content_hint": "按设备/物资/服务分项列明规格型号、品牌产地、数量、单价、合价、税费及运费明细",
            },
            {
                "id": "ml_3_4",
                "title": "报价说明及其他与价格有关的文件",
                "level": 2,
                "chapter_type": "pricing",
                "page_target": 2,
                "content_hint": "报价编制依据、备品备件与易损件价格清单、价格有效期及中小企业声明函（如适用）等",
            },
        ],
    },
}

BID_STRUCTURES: dict[str, dict[str, Any]] = _AliasAwareDict(_RAW_BID_STRUCTURES, STRUCTURE_TYPE_ALIASES)


def resolve_structure_type(structure_type: str | None) -> str:
    """将结构模板键名或中文别名解析为规范键名（如 '部队采购' -> 'military'）。"""
    raw = str(structure_type or "").strip()
    if not raw:
        return "all"
    if raw in _RAW_BID_STRUCTURES:
        return raw
    mapped = STRUCTURE_TYPE_ALIASES.get(raw) or STRUCTURE_TYPE_ALIASES.get(raw.lower())
    if mapped:
        return mapped
    return raw


def get_bid_structure(structure_type: str) -> dict[str, Any] | None:
    """按规范键名或中文别名获取结构模板深拷贝。"""
    resolved = resolve_structure_type(structure_type)
    entry = _RAW_BID_STRUCTURES.get(resolved)
    return copy.deepcopy(entry) if entry is not None else None


def sections_to_outline_tree(sections: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """将扁平 sections（含 level=1/2/3/4 与 is_volume/chapter_type）转为标准嵌套大纲树。"""
    roots: list[dict[str, Any]] = []
    last_by_level: dict[int, dict[str, Any]] = {}

    for idx, sec in enumerate(sections or []):
        if not isinstance(sec, dict):
            continue
        title = str(sec.get("title") or "").strip() or f"标准章节 {idx + 1}"
        try:
            level = int(sec.get("level") or 1)
        except (TypeError, ValueError):
            level = 1

        node: dict[str, Any] = {
            "id": str(sec.get("id") or f"sec_{idx + 1}"),
            "title": title,
            "level": level,
            "children": [],
        }
        if sec.get("is_volume"):
            node["is_volume"] = True
        if sec.get("volume_index") is not None:
            node["volume_index"] = sec["volume_index"]
        if sec.get("chapter_type"):
            node["chapter_type"] = str(sec["chapter_type"])
        if isinstance(sec.get("page_target"), (int, float)):
            node["page_target"] = sec["page_target"]
        if sec.get("content_hint"):
            node["content_hint"] = str(sec["content_hint"])

        if level <= 1 or 1 not in last_by_level:
            node["level"] = 1
            roots.append(node)
            last_by_level = {1: node}
        else:
            clamped = min(level, 4)
            parent_level = clamped - 1
            while parent_level >= 1 and parent_level not in last_by_level:
                parent_level -= 1
            actual_level = parent_level + 1
            node["level"] = actual_level
            last_by_level[parent_level]["children"].append(node)
            last_by_level[actual_level] = node
            for deeper in list(last_by_level.keys()):
                if deeper > actual_level:
                    del last_by_level[deeper]

    return roots


class StructureTemplateSkill(Skill):
    name = "structure_template"
    description = "标书标准结构模板生成（含通用5大模板及部队采购三部分标书模板）"
    category = "generate"
    version = "2.0.0"
    triggers = ["结构模板", "标书结构", "投标函", "技术标", "商务标", "部队采购", "军队采购", "部队采购标书"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        raw_type = str(ctx.parameters.get("structure_type", "all") or "all").strip()
        resolved_type = resolve_structure_type(raw_type)
        tender_text = ctx.parameters.get("tender_text", "")
        skip_llm_customize = bool(ctx.parameters.get("skip_llm_customize", False))

        if resolved_type == "all":
            selected = _RAW_BID_STRUCTURES
        elif resolved_type in _RAW_BID_STRUCTURES:
            selected = {resolved_type: _RAW_BID_STRUCTURES[resolved_type]}
        else:
            return SkillResult(success=False, error=f"未知结构类型: {raw_type}")

        raw_result_structures: dict[str, dict[str, Any]] = {}
        for key, struct in selected.items():
            default_sections = copy.deepcopy(struct["sections"])
            sections = default_sections
            preserve_volumes = any(bool(s.get("is_volume")) for s in default_sections)
            if not skip_llm_customize and ctx.llm is not None and tender_text and len(tender_text) > 100:
                try:
                    sections = await self._customize_with_tender(
                        default_sections,
                        tender_text,
                        ctx,
                        preserve_volumes=preserve_volumes,
                    )
                except Exception as e:
                    logger.warning(f"定制化结构失败，使用默认: {e}")

            outline_chapters = sections_to_outline_tree(sections)
            entry: dict[str, Any] = {
                "name": struct["name"],
                "sections": sections,
                "chapters": outline_chapters,
                "is_multi_volume": preserve_volumes or any(bool(s.get("is_volume")) for s in sections),
                "total_pages": sum(s.get("page_target", 0) for s in sections),
                "total_sections": len(sections),
            }
            if struct.get("recommended_format_template"):
                entry["recommended_format_template"] = struct["recommended_format_template"]
            raw_result_structures[key] = entry

        total_pages = sum(v["total_pages"] for v in raw_result_structures.values())
        total_sections = sum(v["total_sections"] for v in raw_result_structures.values())
        result_structures = _AliasAwareDict(raw_result_structures, STRUCTURE_TYPE_ALIASES)

        return SkillResult(
            success=True,
            data={
                "structures": result_structures,
                "resolved_type": resolved_type,
                "total_pages": total_pages,
                "total_sections": total_sections,
                "available_types": list(_RAW_BID_STRUCTURES.keys()),
                "aliases": dict(STRUCTURE_TYPE_ALIASES),
            },
        )

    @staticmethod
    def _restore_volume_metadata(
        customized: list[dict[str, Any]],
        defaults: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        """确保多册模板经 LLM 定制后仍完整保留全部顶层分册的 is_volume 与 chapter_type 属性。"""
        default_volumes = [s for s in defaults if s.get("is_volume") and int(s.get("level") or 1) == 1]
        if not default_volumes:
            return customized

        default_by_title = {str(s.get("title") or "").strip(): s for s in defaults}
        sanitized: list[dict[str, Any]] = []
        found_vol_titles: set[str] = set()

        for idx, item in enumerate(customized):
            if not isinstance(item, dict):
                continue
            title = str(item.get("title") or "").strip()
            if not title:
                continue
            copy_item = dict(item)
            try:
                level = int(copy_item.get("level") or 1)
            except (TypeError, ValueError):
                level = 1
            copy_item["level"] = level
            if not copy_item.get("id"):
                copy_item["id"] = f"ml_custom_{idx + 1}"

            matched_default = default_by_title.get(title)
            if matched_default is None and level == 1:
                for dv in default_volumes:
                    dv_title = str(dv.get("title") or "")
                    if dv_title and (dv_title in title or title in dv_title):
                        matched_default = dv
                        break

            if level == 1:
                copy_item["is_volume"] = True
                if matched_default:
                    found_vol_titles.add(str(matched_default["title"]))
                    if not copy_item.get("chapter_type"):
                        copy_item["chapter_type"] = matched_default.get("chapter_type", "business")
                    if matched_default.get("volume_index") is not None:
                        copy_item.setdefault("volume_index", matched_default["volume_index"])
                elif not copy_item.get("chapter_type"):
                    copy_item["chapter_type"] = "business"
            elif matched_default and not copy_item.get("chapter_type") and matched_default.get("chapter_type"):
                copy_item["chapter_type"] = matched_default["chapter_type"]

            sanitized.append(copy_item)

        # 若 LLM 丢失了任意标准顶层分册（如丢掉了资格文件/商务技术文件/价格文件），安全回退默认三部分完整骨架
        required_vol_titles = {str(dv["title"]) for dv in default_volumes}
        if not required_vol_titles.issubset(found_vol_titles):
            return defaults
        return sanitized

    async def _customize_with_tender(
        self,
        sections: list[dict],
        tender_text: str,
        ctx: SkillContext,
        *,
        preserve_volumes: bool = False,
    ) -> list[dict]:
        from services.check.skills._passage_matcher import select_relevant_passages

        focused_tender = select_relevant_passages(
            tender_text,
            keywords=["投标文件组成", "格式", "目录", "技术要求", "商务要求", "评分", "资格审查", "售后", "★", "▲"],
            budget=10000,
            include_starred=True,
        )
        section_brief = [
            {
                "id": s.get("id"),
                "title": s.get("title"),
                "level": s.get("level", 1),
                **({"is_volume": True} if s.get("is_volume") else {}),
                **({"chapter_type": s["chapter_type"]} if s.get("chapter_type") else {}),
            }
            for s in sections
        ]
        volume_rule = ""
        if preserve_volumes:
            volume_rule = (
                "\n4. 【分册强约束】必须严格保留全部 level=1 的顶层分册（如资格文件、商务技术文件、价格文件），"
                "保留 is_volume=true 与 chapter_type 字段，仅在各分册下的 level=2 子节做针对性增补或页数调整。"
            )
        messages = [
            {
                "role": "system",
                "content": (
                    "你是标书结构优化专家。根据招标文件内容，调整标书结构模板：\n"
                    "1. 根据招标文件要求增删章节\n"
                    "2. 调整页数目标\n"
                    "3. 添加招标文件特别要求的章节"
                    f"{volume_rule}\n\n"
                    "返回JSON格式的sections数组，每个元素包含id/title/level/page_target/content_hint字段"
                    "（分册节点保留is_volume和chapter_type）。"
                ),
            },
            {
                "role": "user",
                "content": f"默认结构: {json.dumps(section_brief, ensure_ascii=False)}\n\n招标文件关键内容:\n{focused_tender}",
            },
        ]

        result = await ctx.llm.collect_json(messages=messages, temperature=0.2)
        if isinstance(result, dict) and isinstance(result.get("sections"), list):
            result = result["sections"]
        if result and isinstance(result, list):
            if preserve_volumes:
                return self._restore_volume_metadata(result, sections)
            return result
        return sections


class ScoreCoverageSkill(Skill):
    name = "score_coverage"
    description = "评分矩阵覆盖率计算（支持绑定映射直读、高精度规则匹配与轻量 AI 语义核对）"
    category = "generate"
    version = "3.0.0"
    triggers = ["覆盖率", "评分覆盖", "评分矩阵"]

    _SECTION_ENDINGS = (
        "方案", "计划", "体系", "承诺", "说明", "证明", "业绩",
        "团队", "配置", "服务", "保障", "报价", "表", "书", "设计", "措施",
    )

    _STOP_WORDS: frozenset[str] = frozenset({
        # 原停用词
        "方案", "部分", "情况", "要求", "内容", "标准", "评分", "细则", "说明",
        "项目", "提供", "具有", "相关", "能力", "水平",
        # 高频泛词（严禁单泛词误判假覆盖）
        "信息", "安全", "系统", "管理", "设计", "建设", "技术", "服务",
        "企业", "公司", "平台", "综合", "总体", "基本", "表",
        # 常见连接与虚词
        "以及", "及其", "包括", "主要", "具体", "其他", "有关", "方面",
    })

    # 降权结构修饰词：可辅助加分，但不能单独触发命中
    _WEAK_STRUCTURAL_WORDS: frozenset[str] = frozenset({
        "计划", "体系", "措施", "保障", "承诺", "证明", "机制", "工作",
        "文件", "资料", "材料", "报告", "清单", "概况", "简介", "概述",
        "目标", "原则", "流程", "类似", "同类", "重点", "核心", "专业",
    })

    _SP_ID_ORDINAL_RE = re.compile(r"^(?:sp[-_]?)?0*(\d+)$", re.IGNORECASE)
    _TITLE_PREFIX_STRIP_RE = re.compile(
        r"^(?:#{1,6}\s*|"
        r"(?:附件|格式|附表)\s*(?:\d+|[一二三四五六七八九十百零]+)\s*[:：、.．\-—]?\s*|"
        r"第[一二三四五六七八九十百零\d]+[章节部分篇款条项]\s*|"
        r"[一二三四五六七八九十百零]+\s*[、.．]\s*|"
        r"[（(][一二三四五六七八九十百零\d]+[）)]\s*|"
        r"\d+(?:\.\d+)*\s*[、.．)]?\s*)"
    )
    _PUNCT_STRIP_RE = re.compile(r"[\s:：、.．,，;；\-—()（）【】\[\]《》/]+")

    async def execute(self, ctx: SkillContext) -> SkillResult:
        scoring_matrix = ctx.parameters.get("scoring_matrix") or {}
        scoring_points = ctx.parameters.get("scoring_points")
        key_points = ctx.parameters.get("key_points")
        outline_sections = ctx.parameters.get("outline_sections", [])
        use_ai = bool(ctx.parameters.get("use_ai", False))
        tender_scoring_context = str(ctx.parameters.get("tender_scoring_context") or "").strip()

        if not scoring_points and isinstance(key_points, dict):
            scoring_points = key_points.get("scoring_points")

        score_items = self._extract_score_items(scoring_matrix) if scoring_matrix else []

        # 当 scoring_matrix 为空时，自动从 _key_points["scoring_points"] 推导评分项
        if not score_items and isinstance(scoring_points, list) and scoring_points:
            score_items = self._extract_from_scoring_points(scoring_points)
        elif score_items and isinstance(scoring_points, list) and scoring_points:
            # 用 scoring_points 补充丰富字段（sp_id / criteria / suggested_section / evidence_or_focus / category）
            score_items = self._enrich_with_scoring_points(score_items, scoring_points)

        if not score_items:
            return SkillResult(success=False, error="无评分矩阵或评分细则数据")

        # 标准化评分项列表（安全分值 + 规范 sp_id + 序号对齐）
        normalized_items: list[dict[str, Any]] = []
        recovered_by_idx: dict[int, float] = {}
        for item in score_items:
            if not isinstance(item, dict):
                continue
            item_name = str(item.get("item") or item.get("name") or "").strip()
            if not item_name:
                continue
            idx_1based = len(normalized_items) + 1
            raw_sp_id = str(item.get("sp_id") or item.get("id") or "").strip()
            sp_order_idx = item.get("_sp_order_idx")
            if not isinstance(sp_order_idx, int) or sp_order_idx <= 0:
                sp_order_idx = idx_1based
            canonical_sp_id = raw_sp_id or f"SP-{sp_order_idx:03d}"
            category = str(item.get("category") or "未分类").strip() or "未分类"
            had_zero_stored_score = (
                ("_raw_stored_score" in item and float(item.get("_raw_stored_score") or 0.0) <= 0)
                or ("score" in item and _parse_explicit_score_value(item.get("score")) <= 0)
            )
            item_score = extract_scoring_item_score(item)
            if had_zero_stored_score and 0 < item_score <= 100:
                recovered_by_idx[idx_1based] = item_score
            criteria = str(
                item.get("criteria")
                or item.get("full_score_criteria")
                or item.get("description")
                or ""
            ).strip()
            clause_no = str(item.get("clause_no") or "").strip()
            evidence_or_focus = str(item.get("evidence_or_focus") or "").strip()
            explicit_sec = str(
                item.get("suggested_section") or item.get("response_section") or ""
            ).strip()
            normalized_items.append({
                "idx": idx_1based,
                "sp_id": canonical_sp_id,
                "explicit_sp_id": raw_sp_id,
                "sp_order_idx": sp_order_idx,
                "item_name": item_name,
                "category": category,
                "score": item_score,
                "criteria": criteria,
                "clause_no": clause_no,
                "evidence_or_focus": evidence_or_focus,
                "explicit_sec": explicit_sec,
                "default_suggested_section": self._suggest_section_title(item_name, category, explicit_sec),
            })

        if not normalized_items:
            return SkillResult(success=False, error="无评分矩阵或评分细则数据")

        # 第一步（规则表格恢复）：当仍有 score <= 0 条目且传入了招标评分原文片段时，确定性匹配原文评分表补分
        if tender_scoring_context and any(e["score"] <= 0 for e in normalized_items):
            unscored_entries = [e for e in normalized_items if e["score"] <= 0]
            table_recovered = recover_scores_from_tender_text(unscored_entries, tender_scoring_context)
            if table_recovered:
                for entry in normalized_items:
                    if entry["score"] <= 0 and entry["idx"] in table_recovered:
                        val = round(float(table_recovered[entry["idx"]]), 2)
                        if 0 < val <= 100:
                            entry["score"] = val
                            recovered_by_idx[entry["idx"]] = val

        outline_nodes = self._collect_section_nodes(outline_sections)
        binding_index = self._build_score_mapping_index(outline_nodes)

        # 第二步（轻量 AI 语义核对 + 同源顺带补分，零额外 LLM 请求开销）
        used_ai = False
        ai_by_idx: dict[int, dict[str, Any]] = {}
        if use_ai and ctx.llm is not None and hasattr(ctx.llm, "collect_json") and outline_nodes:
            ai_by_idx, used_ai = await self._evaluate_with_ai(
                ctx=ctx,
                normalized_items=normalized_items,
                outline_nodes=outline_nodes,
                tender_scoring_context=tender_scoring_context,
            )

        if used_ai and ai_by_idx:
            for entry in normalized_items:
                if entry["score"] <= 0:
                    ai_dec = ai_by_idx.get(entry["idx"])
                    ai_sc = float(ai_dec.get("score") or 0.0) if isinstance(ai_dec, dict) else 0.0
                    if 0 < ai_sc <= 100:
                        entry["score"] = round(ai_sc, 2)
                        recovered_by_idx[entry["idx"]] = entry["score"]

        coverage_map: dict[str, str] = {}
        covered_items: list[dict[str, Any]] = []
        uncovered_items: list[dict[str, Any]] = []
        node_score_mappings: dict[str, list[dict[str, Any]]] = {}

        for entry in normalized_items:
            idx = entry["idx"]
            item_name = entry["item_name"]
            category = entry["category"]
            item_score = entry["score"]
            criteria = entry["criteria"]
            clause_no = entry["clause_no"]
            evidence_or_focus = entry["evidence_or_focus"]
            explicit_sec = entry["explicit_sec"]
            sp_id = entry["sp_id"]
            suggested_section = entry["default_suggested_section"]
            suggested_parent_id = ""
            suggested_parent_title = ""

            matched_node: dict[str, Any] | None = None
            ai_decision = ai_by_idx.get(idx) if used_ai else None

            if ai_decision is not None:
                if ai_decision.get("covered") and ai_decision.get("matched_node") is not None:
                    matched_node = ai_decision["matched_node"]
                elif not ai_decision.get("covered"):
                    if ai_decision.get("suggested_section"):
                        suggested_section = str(ai_decision["suggested_section"]).strip()
                    suggested_parent_id = str(ai_decision.get("suggested_parent_id") or "").strip()
                    suggested_parent_title = str(ai_decision.get("suggested_parent_title") or "").strip()
                else:
                    # AI 标记 covered 但未给出有效目录节点，回退第一层精准匹配
                    matched_node = self._resolve_rule_match_node(entry, outline_nodes, binding_index)
            else:
                matched_node = self._resolve_rule_match_node(entry, outline_nodes, binding_index)

            if matched_node is not None:
                matched_section = str(matched_node["title"])
                matched_node_id = str(matched_node.get("node_id") or "")
                focus_tip = evidence_or_focus or (criteria[:60] if criteria else "评分细则得分点")
                covered_items.append({
                    "sp_id": sp_id,
                    "score_item": item_name,
                    "category": category,
                    "score": item_score,
                    "criteria": criteria,
                    "clause_no": clause_no,
                    "evidence_or_focus": evidence_or_focus,
                    "matched_node_id": matched_node_id,
                    "matched_section": matched_section,
                    "suggested_section": suggested_section,
                    "suggestion": f"已由「{matched_section}」覆盖，建议重点回应：{focus_tip}",
                })
                coverage_map[item_name] = matched_section
                if matched_node_id:
                    bucket = node_score_mappings.setdefault(matched_node_id, [])
                    bucket.append({
                        "sp_id": sp_id,
                        "item": item_name,
                        "score": item_score,
                    })
            else:
                focus_suffix = f"，重点补充：{evidence_or_focus}" if evidence_or_focus else ""
                score_suffix = f"（{item_score:g}分）" if item_score > 0 else ""
                if suggested_parent_title:
                    suggestion_text = (
                        f"建议在「{suggested_parent_title}」下新增子节「{suggested_section}」"
                        f"覆盖此评分项{score_suffix}{focus_suffix}"
                    )
                else:
                    suggestion_text = (
                        f"建议新增章节「{suggested_section}」覆盖此评分项{score_suffix}{focus_suffix}"
                    )
                uncovered_items.append({
                    "sp_id": sp_id,
                    "score_item": item_name,
                    "category": category,
                    "score": item_score,
                    "criteria": criteria,
                    "clause_no": clause_no,
                    "evidence_or_focus": evidence_or_focus,
                    "matched_node_id": "",
                    "matched_section": "",
                    "suggested_section": suggested_section,
                    "suggested_parent_id": suggested_parent_id,
                    "suggested_parent_title": suggested_parent_title,
                    "suggestion": suggestion_text,
                })

        total_items = len(covered_items) + len(uncovered_items)
        total_score = round(sum(entry["score"] for entry in normalized_items), 2)
        covered_score = round(sum(item["score"] for item in covered_items), 2)
        scored_all = [e for e in normalized_items if e["score"] > 0]
        has_scores = bool(total_score > 0)

        if total_items == 0:
            coverage_rate = 0.0
            score_mode = "item_count"
        elif len(scored_all) == total_items and total_score > 0:
            coverage_rate = round(covered_score / total_score * 100, 1)
            score_mode = "weighted"
        elif total_score <= 0:
            coverage_rate = round(len(covered_items) / total_items * 100, 1)
            score_mode = "item_count"
        else:
            scored_ratio = len(scored_all) / total_items
            unscored_total = total_items - len(scored_all)
            unscored_covered = sum(1 for c in covered_items if c["score"] <= 0)
            rate_val = (
                scored_ratio * (covered_score / total_score)
                + (1.0 - scored_ratio) * (unscored_covered / unscored_total)
            )
            coverage_rate = round(rate_val * 100, 1)
            score_mode = "mixed"

        recovered_scores: list[dict[str, Any]] = [
            {
                "idx": entry["idx"],
                "sp_id": entry["sp_id"],
                "item_name": entry["item_name"],
                "score": entry["score"],
            }
            for entry in normalized_items
            if entry["idx"] in recovered_by_idx and entry["score"] > 0
        ]

        return SkillResult(
            success=True,
            data={
                "coverage_rate": coverage_rate,
                "total_items": total_items,
                "covered_items": len(covered_items),
                "uncovered_items": len(uncovered_items),
                "total_score": total_score,
                "covered_score": covered_score,
                "has_scores": has_scores,
                "score_mode": score_mode,
                "coverage_map": coverage_map,
                "covered_detail": covered_items,
                "uncovered_detail": uncovered_items,
                "used_ai": used_ai,
                "node_score_mappings": node_score_mappings,
                "recovered_scores": recovered_scores,
            },
        )

    def _suggest_section_title(self, item_name: str, category: str, explicit_suggestion: str = "") -> str:
        """未覆盖项优先使用 suggested_section，缺失时按评分项名称与类别智能命名章节标题。"""
        if explicit_suggestion:
            return explicit_suggestion
        name = item_name.strip()
        if not name:
            return "评分项专项应答方案"
        if any(name.endswith(end) for end in self._SECTION_ENDINGS):
            return name
        if any(w in category for w in ("价格", "报价")):
            return name if "报价" in name else f"{name}与报价说明"
        if any(w in category for w in ("商务", "资质", "业绩")) or any(w in name for w in ("业绩", "资质", "证书", "信誉", "财务")):
            return f"{name}证明与说明"
        if any(w in category for w in ("服务", "售后")) or any(w in name for w in ("售后", "运维", "培训", "质保")):
            return f"{name}保障方案"
        return f"{name}应答方案"

    def _extract_from_scoring_points(self, scoring_points: list) -> list[dict]:
        items: list[dict] = []
        for sp_idx, sp in enumerate(scoring_points, start=1):
            if not isinstance(sp, dict):
                continue
            name = str(sp.get("item") or sp.get("name") or "").strip()
            if not name:
                continue
            sp_id = str(sp.get("sp_id") or sp.get("id") or "").strip()
            score_val = extract_scoring_item_score(sp)
            explicit_max = _parse_explicit_score_value(sp.get("max_score"))
            max_score_val = explicit_max if explicit_max > 0 else score_val
            entry: dict[str, Any] = {
                "id": sp_id,
                "sp_id": sp_id,
                "_sp_order_idx": sp_idx,
                "_raw_stored_score": _parse_explicit_score_value(sp.get("score")),
                "name": name,
                "item": name,
                "category": str(sp.get("category") or "未分类"),
                "score": score_val,
                "max_score": max_score_val,
                "criteria": str(sp.get("full_score_criteria") or sp.get("criteria") or sp.get("description") or ""),
                "clause_no": str(sp.get("clause_no") or ""),
                "evidence_or_focus": str(sp.get("evidence_or_focus") or ""),
                "suggested_section": str(sp.get("suggested_section") or sp.get("response_section") or ""),
            }
            if isinstance(sp.get("score_tiers"), list):
                entry["score_tiers"] = list(sp["score_tiers"])
            if isinstance(sp.get("source"), dict):
                entry["source"] = dict(sp["source"])
            if isinstance(sp.get("source_quote"), str) and sp["source_quote"].strip():
                entry["source_quote"] = sp["source_quote"].strip()
            items.append(entry)
        return items

    def _enrich_with_scoring_points(self, matrix_items: list[dict], scoring_points: list) -> list[dict]:
        trailing_score_re = re.compile(
            r"[（(\[【]\s*(?:(?:满分|分值|最高)\s*[：:为]?\s*)?\d+(?:\.\d+)?\s*分\s*[）)\]】]\s*$"
        )
        sp_by_name: dict[str, tuple[int, dict]] = {}
        sp_by_base_name: dict[str, tuple[int, dict]] = {}
        for sp_idx, sp in enumerate(scoring_points, start=1):
            if not isinstance(sp, dict):
                continue
            name = str(sp.get("item") or sp.get("name") or "").strip().lower()
            if name and name not in sp_by_name:
                sp_by_name[name] = (sp_idx, sp)
            base_name = trailing_score_re.sub("", name).strip()
            if base_name and base_name not in sp_by_base_name:
                sp_by_base_name[base_name] = (sp_idx, sp)

        enriched: list[dict] = []
        for m_idx, item in enumerate(matrix_items, start=1):
            if not isinstance(item, dict):
                continue
            copy_item = dict(item)
            copy_item.setdefault("_raw_stored_score", _parse_explicit_score_value(item.get("score")))
            name_key = str(copy_item.get("item") or copy_item.get("name") or "").strip().lower()
            matched_sp = sp_by_name.get(name_key)
            if not matched_sp and name_key:
                base_key = trailing_score_re.sub("", name_key).strip()
                matched_sp = sp_by_base_name.get(base_key)
            if matched_sp:
                sp_idx, sp = matched_sp
                cur_score = extract_scoring_item_score(copy_item)
                copy_item["_sp_order_idx"] = sp_idx
                if not copy_item.get("sp_id") and not copy_item.get("id"):
                    sp_id = str(sp.get("sp_id") or sp.get("id") or "").strip()
                    if sp_id:
                        copy_item["sp_id"] = sp_id
                        copy_item["id"] = sp_id
                if not copy_item.get("category") or copy_item.get("category") == "未分类":
                    copy_item["category"] = sp.get("category") or copy_item.get("category") or "未分类"
                if not copy_item.get("criteria"):
                    copy_item["criteria"] = (
                        sp.get("full_score_criteria") or sp.get("criteria") or sp.get("description") or ""
                    )
                if not copy_item.get("suggested_section") and not copy_item.get("response_section"):
                    copy_item["suggested_section"] = sp.get("suggested_section") or sp.get("response_section") or ""
                if not copy_item.get("evidence_or_focus"):
                    copy_item["evidence_or_focus"] = sp.get("evidence_or_focus") or ""
                if not copy_item.get("clause_no"):
                    copy_item["clause_no"] = sp.get("clause_no") or ""
                if not copy_item.get("score_tiers") and isinstance(sp.get("score_tiers"), list):
                    copy_item["score_tiers"] = list(sp["score_tiers"])
                if not copy_item.get("source") and isinstance(sp.get("source"), dict):
                    copy_item["source"] = dict(sp["source"])
                if not copy_item.get("source_quote") and isinstance(sp.get("source_quote"), str) and sp["source_quote"].strip():
                    copy_item["source_quote"] = sp["source_quote"].strip()
                if cur_score <= 0:
                    sp_score = extract_scoring_item_score(sp)
                    if sp_score > 0:
                        copy_item["score"] = sp_score
                        existing_max = _parse_explicit_score_value(copy_item.get("max_score"))
                        copy_item["max_score"] = existing_max if existing_max > 0 else sp_score
            else:
                copy_item.setdefault("_sp_order_idx", m_idx)
            enriched.append(copy_item)
        return enriched

    def _extract_score_items(self, matrix: dict | list) -> list[dict]:
        items: list[dict] = []
        if isinstance(matrix, list):
            return [dict(i) if isinstance(i, dict) else {"name": str(i), "score": 0} for i in matrix]
        if not isinstance(matrix, dict):
            return []

        # 优先读取标准数组键，避免误把 warnings 等辅助数组当评分项
        for std_key in ("rows", "items", "scoring_points"):
            val = matrix.get(std_key)
            if isinstance(val, list) and val:
                for item in val:
                    if isinstance(item, dict):
                        items.append(dict(item))
                    elif isinstance(item, str) and item.strip():
                        items.append({"name": item.strip(), "score": 0})
                return items

        for key, value in matrix.items():
            if key in ("warnings", "errors", "notes"):
                continue
            if isinstance(value, list):
                for item in value:
                    if isinstance(item, dict):
                        copy_item = dict(item)
                        if not copy_item.get("category"):
                            copy_item["category"] = str(key)
                        items.append(copy_item)
                    elif isinstance(item, str) and item.strip():
                        items.append({"name": item.strip(), "category": str(key), "score": 0})
            elif isinstance(value, dict):
                sub_items = self._extract_score_items(value)
                for si in sub_items:
                    if not si.get("category"):
                        si["category"] = str(key)
                items.extend(sub_items)

        return items

    def _collect_section_nodes(
        self,
        sections: list,
        *,
        current_level: int = 1,
        parent_id: str = "",
        parent_title: str = "",
    ) -> list[dict[str, Any]]:
        """递归遍历 1~4+ 级目录树，保留 node_id、level、title、score_mapping 与父节点信息。"""
        nodes: list[dict[str, Any]] = []
        for section in sections or []:
            if isinstance(section, str) and section.strip():
                nodes.append({
                    "node_id": "",
                    "level": current_level,
                    "title": section.strip(),
                    "score_mapping": [],
                    "parent_id": parent_id,
                    "parent_title": parent_title,
                })
            elif isinstance(section, dict):
                title = str(section.get("title") or "").strip()
                node_id = str(section.get("id") or section.get("node_id") or "").strip()
                if node_id.lower() in ("none", "null", "undefined"):
                    node_id = ""
                try:
                    node_level = int(section.get("level") or current_level)
                except (TypeError, ValueError):
                    node_level = current_level
                raw_sm = section.get("score_mapping")
                sm_list = list(raw_sm) if isinstance(raw_sm, list) else []
                if title:
                    nodes.append({
                        "node_id": node_id,
                        "level": node_level,
                        "title": title,
                        "score_mapping": sm_list,
                        "parent_id": parent_id,
                        "parent_title": parent_title,
                    })
                children = section.get("children") or []
                if isinstance(children, list) and children:
                    nodes.extend(
                        self._collect_section_nodes(
                            children,
                            current_level=node_level + 1,
                            parent_id=node_id or parent_id,
                            parent_title=title or parent_title,
                        )
                    )
        return nodes

    def _collect_section_titles(self, sections: list) -> list[str]:
        return [n["title"] for n in self._collect_section_nodes(sections) if n.get("title")]

    @classmethod
    def _parse_sp_ordinal(cls, raw: Any) -> int | None:
        if isinstance(raw, bool):
            return None
        if isinstance(raw, int):
            return raw if raw > 0 else None
        if isinstance(raw, str):
            m = cls._SP_ID_ORDINAL_RE.match(raw.strip())
            if m:
                val = int(m.group(1))
                return val if val > 0 else None
        return None

    @classmethod
    def _normalize_sp_id_keys(cls, raw_id: str) -> set[str]:
        s = (raw_id or "").strip().lower()
        if not s:
            return set()
        keys = {s}
        ordinal = cls._parse_sp_ordinal(s)
        if ordinal is not None:
            keys.update({
                f"sp-{ordinal}",
                f"sp-{ordinal:03d}",
                f"sp_{ordinal}",
                f"sp_{ordinal:03d}",
            })
        return keys

    @classmethod
    def _clean_core_text(cls, text: str) -> str:
        s = (text or "").strip()
        if not s:
            return ""
        stripped = cls._TITLE_PREFIX_STRIP_RE.sub("", s).strip()
        return cls._PUNCT_STRIP_RE.sub("", stripped or s).lower()

    def _build_score_mapping_index(self, outline_nodes: list[dict[str, Any]]) -> dict[str, dict[Any, dict[str, Any]]]:
        """从 1~4 级节点的 score_mapping 构建按 sp_id / 评分项序号 / 评分项名称的精确索引。"""
        by_sp_id: dict[str, dict[str, Any]] = {}
        by_ordinal: dict[int, dict[str, Any]] = {}
        by_name: dict[str, dict[str, Any]] = {}

        def _register(mapping: dict[Any, dict[str, Any]], key: Any, node: dict[str, Any]) -> None:
            existing = mapping.get(key)
            # 若父节点与子节点同时绑定同一评分项，优先保留更精细的深层子节点
            if existing is None or int(node.get("level") or 1) > int(existing.get("level") or 1):
                mapping[key] = node

        for node in outline_nodes:
            for entry in node.get("score_mapping") or []:
                if isinstance(entry, dict):
                    raw_sid = str(entry.get("sp_id") or entry.get("id") or "").strip()
                    if raw_sid:
                        for k in self._normalize_sp_id_keys(raw_sid):
                            _register(by_sp_id, k, node)
                        ord_v = self._parse_sp_ordinal(raw_sid)
                        if ord_v is not None:
                            _register(by_ordinal, ord_v, node)
                    for idx_key in ("idx", "index", "sp_index", "order"):
                        ord_v = self._parse_sp_ordinal(entry.get(idx_key))
                        if ord_v is not None:
                            _register(by_ordinal, ord_v, node)
                    raw_item = str(
                        entry.get("score_item") or entry.get("item") or entry.get("name") or ""
                    ).strip()
                    if raw_item:
                        _register(by_name, raw_item.lower(), node)
                        norm_item = self._clean_core_text(raw_item)
                        if norm_item:
                            _register(by_name, norm_item, node)
                elif isinstance(entry, str):
                    s = entry.strip()
                    if not s:
                        continue
                    ord_v = self._parse_sp_ordinal(s)
                    if ord_v is not None:
                        _register(by_ordinal, ord_v, node)
                        for k in self._normalize_sp_id_keys(s):
                            _register(by_sp_id, k, node)
                    else:
                        _register(by_sp_id, s.lower(), node)
                        _register(by_name, s.lower(), node)
                        norm_s = self._clean_core_text(s)
                        if norm_s:
                            _register(by_name, norm_s, node)
                elif isinstance(entry, int) and not isinstance(entry, bool) and entry > 0:
                    _register(by_ordinal, entry, node)

        return {
            "by_sp_id": by_sp_id,
            "by_ordinal": by_ordinal,
            "by_name": by_name,
        }

    def _find_bound_node(
        self,
        entry: dict[str, Any],
        binding_index: dict[str, dict[Any, dict[str, Any]]],
    ) -> dict[str, Any] | None:
        by_sp_id = binding_index["by_sp_id"]
        by_ordinal = binding_index["by_ordinal"]
        by_name = binding_index["by_name"]

        # 1) 显式 sp_id 精确匹配（兼容 SP-001 / SP-1 / sp_1）
        explicit_sp_id = str(entry.get("explicit_sp_id") or "").strip()
        if explicit_sp_id:
            for k in self._normalize_sp_id_keys(explicit_sp_id):
                if k in by_sp_id:
                    return by_sp_id[k]
            exp_ord = self._parse_sp_ordinal(explicit_sp_id)
            if exp_ord is not None and exp_ord in by_ordinal:
                return by_ordinal[exp_ord]

        # 2) 按 scoring_points 列表顺序对齐的 sp_id / 序号匹配（仅在无显式冲突 sp_id 时使用）
        if not explicit_sp_id:
            canonical_sp_id = str(entry.get("sp_id") or "").strip()
            for k in self._normalize_sp_id_keys(canonical_sp_id):
                if k in by_sp_id:
                    return by_sp_id[k]
            sp_order_idx = entry.get("sp_order_idx")
            if isinstance(sp_order_idx, int) and sp_order_idx in by_ordinal:
                return by_ordinal[sp_order_idx]

        # 3) 评分项名称精确匹配
        item_name = str(entry.get("item_name") or "").strip()
        if item_name:
            if item_name.lower() in by_name:
                return by_name[item_name.lower()]
            norm_name = self._clean_core_text(item_name)
            if norm_name and norm_name in by_name:
                return by_name[norm_name]

        return None

    def _strip_token_stop_affixes(self, tok: str) -> str:
        """剥离复合词首尾的高频泛词（如 信息安全 -> ''，架构设计 -> 架构，售后服务 -> 售后）。"""
        t = (tok or "").strip().lower()
        if not t or t in self._STOP_WORDS:
            return ""
        changed = True
        while changed and len(t) >= 2:
            changed = False
            if t in self._STOP_WORDS:
                return ""
            for sw in self._STOP_WORDS:
                if len(sw) >= 2 and len(t) > len(sw):
                    if t.startswith(sw):
                        t = t[len(sw) :]
                        changed = True
                        break
                    if t.endswith(sw):
                        t = t[: -len(sw)]
                        changed = True
                        break
            if not changed and len(t) >= 3 and t.endswith("表"):
                t = t[:-1]
                changed = True
        if len(t) < 2 or t in self._STOP_WORDS:
            return ""
        return t

    def _extract_domain_features(self, core_text: str) -> tuple[set[str], set[str], set[str]]:
        """提取去高频泛词后的：(强专业词集合, 强专业双字词组集合, 弱结构词集合)。"""
        if not core_text:
            return set(), set(), set()

        raw_tokens: list[str] = []
        try:
            import jieba

            raw_tokens = [w.strip().lower() for w in jieba.cut(core_text) if w.strip()]
        except Exception:
            raw_tokens = [w.lower() for w in re.findall(r"[a-z0-9]+|[\u4e00-\u9fff]+", core_text)]

        strong_terms: set[str] = set()
        weak_terms: set[str] = set()
        strong_segments: list[str] = []
        cur_seg_parts: list[str] = []

        def _flush_seg() -> None:
            if cur_seg_parts:
                strong_segments.append("".join(cur_seg_parts))
                cur_seg_parts.clear()

        for tok in raw_tokens:
            if tok in self._STOP_WORDS or len(tok) < 2:
                _flush_seg()
                continue
            cleaned = self._strip_token_stop_affixes(tok)
            if not cleaned:
                _flush_seg()
                continue
            if cleaned in self._WEAK_STRUCTURAL_WORDS:
                weak_terms.add(cleaned)
                _flush_seg()
                continue
            strong_terms.add(cleaned)
            cur_seg_parts.append(cleaned)
        _flush_seg()

        strong_bigrams: set[str] = set()
        for seg in strong_segments:
            if len(seg) < 2:
                continue
            if re.fullmatch(r"[a-z0-9]+", seg):
                strong_bigrams.add(seg)
                continue
            for i in range(len(seg) - 1):
                bg = seg[i : i + 2]
                if bg not in self._STOP_WORDS and bg not in self._WEAK_STRUCTURAL_WORDS:
                    strong_bigrams.add(bg)

        return strong_terms, strong_bigrams, weak_terms

    def _score_title_match(self, query_text: str, section_title: str) -> float:
        """高精度规则匹配得分（0.0 表示不匹配），杜绝单泛词假覆盖。"""
        q_core = self._clean_core_text(query_text)
        t_core = self._clean_core_text(section_title)
        if not q_core or not t_core:
            return 0.0

        # 1) 去前缀标点后完全一致
        if q_core == t_core and len(q_core) >= 2:
            return 100.0

        q_strong, q_bigrams, q_weak = self._extract_domain_features(q_core)
        t_strong, t_bigrams, t_weak = self._extract_domain_features(t_core)

        # 2) 直接完整子串包含（要求较短方核心词长度 >= 3 且非纯泛词）
        if q_core in t_core or t_core in q_core:
            shorter = q_core if len(q_core) <= len(t_core) else t_core
            longer = t_core if len(q_core) <= len(t_core) else q_core
            if len(shorter) >= 3:
                s_strong, _, _ = self._extract_domain_features(shorter)
                if s_strong:
                    return 85.0 + min(10.0, len(shorter) / max(len(longer), 1) * 10.0)
                # 兜底：若双方本身都属于高频泛词标题（如“技术方案” vs “总体技术方案”），仅高覆盖比 >= 0.65 允许匹配
                if len(shorter) >= 4 and (len(shorter) / max(len(longer), 1)) >= 0.65:
                    return 75.0

        # 3) 去除高频泛词后的专业词 + 双字词组多词重合得分
        if not q_strong or not t_strong:
            return 0.0

        term_hits = q_strong & t_strong
        bigram_hits = q_bigrams & t_bigrams
        weak_hits = q_weak & t_weak

        if not term_hits and len(bigram_hits) < 2:
            return 0.0

        score = len(term_hits) * 3.0 + len(bigram_hits) * 1.5 + len(weak_hits) * 0.5
        q_bigram_ratio = len(bigram_hits) / max(len(q_bigrams), 1)

        # 多专业词重合，或双字词组重合达到评分项核心词组 >= 50%
        if (len(term_hits) >= 2 or (len(bigram_hits) >= 2 and q_bigram_ratio >= 0.5)) and score >= 4.5:
            return score

        # 单强专业词：必须满足“评分项核心专业词全覆盖”或“双核心词且辅以弱结构词/长专业词”
        if len(term_hits) == 1 and score >= 4.5:
            only_term = next(iter(term_hits))
            if len(q_strong) == 1 or (
                len(q_strong) == 2
                and (len(only_term) >= 3 or (len(weak_hits) >= 1 and score >= 5.0))
            ):
                return score

        return 0.0

    def _find_matching_node(
        self,
        query_text: str,
        outline_nodes: list[dict[str, Any]],
    ) -> dict[str, Any] | None:
        if not query_text or not outline_nodes:
            return None
        best_node: dict[str, Any] | None = None
        best_score = 0.0
        for node in outline_nodes:
            title = str(node.get("title") or "").strip()
            if not title:
                continue
            sc = self._score_title_match(query_text, title)
            if sc > best_score:
                best_score = sc
                best_node = node
        return best_node if best_score > 0.0 else None

    def _resolve_rule_match_node(
        self,
        entry: dict[str, Any],
        outline_nodes: list[dict[str, Any]],
        binding_index: dict[str, dict[Any, dict[str, Any]]],
    ) -> dict[str, Any] | None:
        # 1) 优先直读节点已绑定的 score_mapping
        bound = self._find_bound_node(entry, binding_index)
        if bound is not None:
            return bound
        # 2) 高精度规则匹配评分项名称
        matched = self._find_matching_node(entry["item_name"], outline_nodes)
        if matched is None and entry.get("explicit_sec"):
            matched = self._find_matching_node(entry["explicit_sec"], outline_nodes)
        return matched

    def _find_matching_section(self, score_item: str, sections: list) -> str:
        """向后兼容辅助方法：返回高精度匹配命中的章节标题。"""
        if not score_item or not sections:
            return ""
        nodes = self._collect_section_nodes(sections)
        matched = self._find_matching_node(score_item, nodes)
        return str(matched["title"]) if matched else ""

    async def _evaluate_with_ai(
        self,
        *,
        ctx: SkillContext,
        normalized_items: list[dict[str, Any]],
        outline_nodes: list[dict[str, Any]],
        tender_scoring_context: str = "",
    ) -> tuple[dict[int, dict[str, Any]], bool]:
        """第二层：将评分项与 1~4 级目录树组装为紧凑 JSON Prompt，调用 AI 做招投标语义覆盖核对（缺分时同源顺带查明满分）。"""
        items_payload = [
            {
                "idx": e["idx"],
                "item": e["item_name"],
                "category": e["category"],
                "score": e["score"],
                "criteria": e["criteria"][:120],
            }
            for e in normalized_items
        ]
        outline_payload = [
            {
                "node_id": n["node_id"] or f"__idx_{i}",
                "level": n["level"],
                "title": n["title"],
            }
            for i, n in enumerate(outline_nodes)
        ]

        node_by_id: dict[str, dict[str, Any]] = {}
        node_by_title: dict[str, dict[str, Any]] = {}
        node_by_core: dict[str, dict[str, Any]] = {}
        for i, n in enumerate(outline_nodes):
            eff_id = n["node_id"] or f"__idx_{i}"
            node_by_id[eff_id] = n
            if n["node_id"]:
                node_by_id[n["node_id"]] = n
            tl = n["title"].strip().lower()
            if tl and tl not in node_by_title:
                node_by_title[tl] = n
            tc = self._clean_core_text(n["title"])
            if tc and tc not in node_by_core:
                node_by_core[tc] = n

        clean_scoring_ctx = (tender_scoring_context or "").strip()
        need_score_recovery = bool(clean_scoring_ctx and any(e["score"] <= 0 for e in normalized_items))

        score_recovery_instruction = ""
        json_schema_example = (
            '{"results": [{"idx": 1, "covered": true, "matched_node_id": "节点ID", '
            '"matched_section": "命中的目录标题", "suggested_section": "", '
            '"suggested_parent_id": "", "suggested_parent_title": ""}]}'
        )
        if need_score_recovery:
            score_recovery_instruction = (
                "5. 若【评分项清单】中有 score 为 0 的条目，请同时对照【招标文件评标办法与评分标准原文片段】"
                "查明该项在原招标评分表中的真实满分数字并在对应结果对象中返回 `\"score\": 数字`"
                "（若原文为大类总分×权重百分比请折算出具体分值；若招标文件确属合格制/定性评审未设单项分值则返回 0；"
                "已有正分值的条目保持原分值）。\n"
            )
            json_schema_example = (
                '{"results": [{"idx": 1, "covered": true, "matched_node_id": "节点ID", '
                '"matched_section": "命中的目录标题", "suggested_section": "", '
                '"suggested_parent_id": "", "suggested_parent_title": "", "score": 10}]}'
            )

        user_content = (
            "【评分项清单】\n"
            f"{json.dumps(items_payload, ensure_ascii=False, separators=(',', ':'))}\n\n"
            "【当前投标目录树（1~4级）】\n"
            f"{json.dumps(outline_payload, ensure_ascii=False, separators=(',', ':'))}"
        )
        if need_score_recovery:
            user_content += (
                "\n\n【招标文件评标办法与评分标准原文片段】\n"
                f"{clean_scoring_ctx[:20000]}"
            )

        messages = [
            {
                "role": "system",
                "content": (
                    "你是资深招投标评标专家。请对照【评分项清单】与【当前投标目录树（1~4级）】，"
                    "从招投标专业语义逐条判断每条评分项是否已被现有目录的某一章或小节实质覆盖：\n"
                    "1. 准确识别专业同义与职能对应（例如「拟派项目负责人资历」可由「3.4 核心团队与项目经理配置」覆盖，"
                    "「故障恢复」可由「容灾备份与应急预案」覆盖）；若某二级/三级/四级小节最精准对应，优先返回该具体小节的 node_id 与 title；\n"
                    "2. 严格避免仅因「信息/安全/系统/管理/服务/企业」等泛词撞字产生的假覆盖（例如「项目基本信息」绝不能覆盖「信息安全等级保护设计」）；\n"
                    "3. 对真正未覆盖的漏项（covered=false）：\n"
                    "   - 给出简洁专业的建议补充章节/小节标题 `suggested_section`；\n"
                    "   - 若该漏项适合作为子节挂在现有某一级章下（例如将「本地化售后网点证明」挂在「第五章 售后服务方案」下），"
                    "返回该现有父章的 `suggested_parent_id` 与 `suggested_parent_title`；\n"
                    "   - 若应独立新建一级章，则 `suggested_parent_id` 与 `suggested_parent_title` 均返回空字符串 \"\"；\n"
                    "4. 严禁编造目录树中不存在的 node_id。\n"
                    f"{score_recovery_instruction}"
                    "只返回标准 JSON，不要输出任何额外文字：\n"
                    f"{json_schema_example}"
                ),
            },
            {
                "role": "user",
                "content": user_content,
            },
        ]

        try:
            raw = await ctx.llm.collect_json(messages=messages, temperature=0.1)
        except Exception as exc:
            logger.warning(f"[ScoreCoverageSkill] AI 语义核对调用异常，自动回退高精度规则匹配: {exc}")
            return {}, False

        raw_rows: list[Any] = []
        if isinstance(raw, dict):
            for key in ("results", "items", "matches", "coverage", "rows"):
                val = raw.get(key)
                if isinstance(val, list):
                    raw_rows = val
                    break
        elif isinstance(raw, list):
            raw_rows = raw

        if not raw_rows:
            logger.warning("[ScoreCoverageSkill] AI 语义核对返回空结构，自动回退高精度规则匹配")
            return {}, False

        idx_by_name = {e["item_name"].lower(): e["idx"] for e in normalized_items}
        parsed: dict[int, dict[str, Any]] = {}

        def _resolve_node(raw_nid: str, raw_title: str) -> dict[str, Any] | None:
            nid = (raw_nid or "").strip()
            if nid and nid in node_by_id:
                return node_by_id[nid]
            t = (raw_title or "").strip()
            if t:
                if t.lower() in node_by_title:
                    return node_by_title[t.lower()]
                tc = self._clean_core_text(t)
                if tc and tc in node_by_core:
                    return node_by_core[tc]
            return None

        for row in raw_rows:
            if not isinstance(row, dict):
                continue
            raw_idx = row.get("idx")
            item_idx: int | None = None
            if isinstance(raw_idx, int) and not isinstance(raw_idx, bool):
                item_idx = raw_idx
            elif isinstance(raw_idx, str) and raw_idx.strip().isdigit():
                item_idx = int(raw_idx.strip())
            if item_idx is None:
                r_name = str(row.get("item") or row.get("score_item") or row.get("name") or "").strip().lower()
                item_idx = idx_by_name.get(r_name)
            if item_idx is None or not (1 <= item_idx <= len(normalized_items)):
                continue

            matched_nid = str(row.get("matched_node_id") or "").strip()
            matched_sec = str(row.get("matched_section") or "").strip()
            resolved_node = _resolve_node(matched_nid, matched_sec)

            raw_covered = row.get("covered")
            if isinstance(raw_covered, bool):
                is_covered = raw_covered
            else:
                is_covered = bool(resolved_node is not None)

            raw_ai_score = row.get("score")
            ai_score = _parse_explicit_score_value(raw_ai_score) if raw_ai_score is not None else 0.0
            if not (0 < ai_score <= 100):
                ai_score = 0.0

            if is_covered and resolved_node is not None:
                entry_parsed: dict[str, Any] = {
                    "covered": True,
                    "matched_node": resolved_node,
                }
            elif not is_covered:
                s_sec = str(row.get("suggested_section") or "").strip()
                sp_id = str(row.get("suggested_parent_id") or "").strip()
                sp_title = str(row.get("suggested_parent_title") or "").strip()
                parent_node = _resolve_node(sp_id, sp_title) if (sp_id or sp_title) else None
                if parent_node is not None:
                    sp_id = str(parent_node.get("node_id") or "")
                    sp_title = str(parent_node.get("title") or "")
                else:
                    sp_id = ""
                    sp_title = ""
                entry_parsed = {
                    "covered": False,
                    "matched_node": None,
                    "suggested_section": s_sec,
                    "suggested_parent_id": sp_id,
                    "suggested_parent_title": sp_title,
                }
            else:
                # AI 宣称 covered=True 但给出的节点不存在，标记为 covered=True & matched_node=None 触发单项规则回退
                entry_parsed = {
                    "covered": True,
                    "matched_node": None,
                }
            if ai_score > 0:
                entry_parsed["score"] = round(ai_score, 2)
            parsed[item_idx] = entry_parsed

        if not parsed:
            logger.warning("[ScoreCoverageSkill] AI 语义核对未能解析出有效条目，自动回退高精度规则匹配")
            return {}, False

        return parsed, True
