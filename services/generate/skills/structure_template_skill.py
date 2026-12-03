from __future__ import annotations

import copy
import json
import logging
from typing import Any

from core.skill_engine.base import Skill, SkillContext, SkillResult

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
    """将扁平 sections（含 level=1/2/3 与 is_volume/chapter_type）转为标准嵌套大纲树。"""
    roots: list[dict[str, Any]] = []
    last_l1: dict[str, Any] | None = None
    last_l2: dict[str, Any] | None = None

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

        if level <= 1 or last_l1 is None:
            node["level"] = 1
            roots.append(node)
            last_l1 = node
            last_l2 = None
        elif level == 2 or last_l2 is None:
            node["level"] = 2
            last_l1["children"].append(node)
            last_l2 = node
        else:
            node["level"] = 3
            last_l2["children"].append(node)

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
    description = "评分矩阵覆盖率计算"
    category = "generate"
    version = "2.0.0"
    triggers = ["覆盖率", "评分覆盖", "评分矩阵"]

    _SECTION_ENDINGS = (
        "方案", "计划", "体系", "承诺", "说明", "证明", "业绩",
        "团队", "配置", "服务", "保障", "报价", "表", "书", "设计", "措施",
    )

    async def execute(self, ctx: SkillContext) -> SkillResult:
        scoring_matrix = ctx.parameters.get("scoring_matrix") or {}
        scoring_points = ctx.parameters.get("scoring_points")
        key_points = ctx.parameters.get("key_points")
        outline_sections = ctx.parameters.get("outline_sections", [])

        if not scoring_points and isinstance(key_points, dict):
            scoring_points = key_points.get("scoring_points")

        score_items = self._extract_score_items(scoring_matrix) if scoring_matrix else []

        # 当 scoring_matrix 为空时，自动从 _key_points["scoring_points"] 推导评分项
        if not score_items and isinstance(scoring_points, list) and scoring_points:
            score_items = self._extract_from_scoring_points(scoring_points)
        elif score_items and isinstance(scoring_points, list) and scoring_points:
            # 用 scoring_points 补充丰富字段（criteria / suggested_section / evidence_or_focus / category）
            score_items = self._enrich_with_scoring_points(score_items, scoring_points)

        if not score_items:
            return SkillResult(success=False, error="无评分矩阵或评分细则数据")

        # 分值安全转数字（兼容 "10"、"10分" 等字符串），避免求和时 TypeError
        for item in score_items:
            if isinstance(item, dict):
                item["score"] = _coerce_score(item.get("score", item.get("weight", 0)))

        coverage_map = {}
        covered_items = []
        uncovered_items = []

        for item in score_items:
            item_name = str(item.get("item") or item.get("name") or "").strip()
            if not item_name:
                continue
            category = str(item.get("category") or "未分类").strip() or "未分类"
            item_score = item.get("score", 0.0)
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
            suggested_section = self._suggest_section_title(item_name, category, explicit_sec)

            matched_section = self._find_matching_section(item_name, outline_sections)
            if not matched_section and explicit_sec:
                matched_section = self._find_matching_section(explicit_sec, outline_sections)

            if matched_section:
                focus_tip = evidence_or_focus or (criteria[:60] if criteria else "评分细则得分点")
                covered_items.append({
                    "score_item": item_name,
                    "category": category,
                    "score": item_score,
                    "criteria": criteria,
                    "clause_no": clause_no,
                    "evidence_or_focus": evidence_or_focus,
                    "matched_section": matched_section,
                    "suggested_section": suggested_section,
                    "suggestion": f"已由「{matched_section}」覆盖，建议重点回应：{focus_tip}",
                })
                coverage_map[item_name] = matched_section
            else:
                focus_suffix = f"，重点补充：{evidence_or_focus}" if evidence_or_focus else ""
                uncovered_items.append({
                    "score_item": item_name,
                    "category": category,
                    "score": item_score,
                    "criteria": criteria,
                    "clause_no": clause_no,
                    "evidence_or_focus": evidence_or_focus,
                    "matched_section": "",
                    "suggested_section": suggested_section,
                    "suggestion": f"建议新增章节「{suggested_section}」覆盖此评分项（{item_score:g}分）{focus_suffix}",
                })

        total_score = round(sum(item.get("score", 0) for item in score_items), 2)
        covered_score = round(sum(item["score"] for item in covered_items), 2)
        coverage_rate = round(covered_score / max(total_score, 1) * 100, 1)

        return SkillResult(
            success=True,
            data={
                "coverage_rate": coverage_rate,
                "total_items": len(covered_items) + len(uncovered_items),
                "covered_items": len(covered_items),
                "uncovered_items": len(uncovered_items),
                "total_score": total_score,
                "covered_score": covered_score,
                "coverage_map": coverage_map,
                "covered_detail": covered_items,
                "uncovered_detail": uncovered_items,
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
        for sp in scoring_points:
            if not isinstance(sp, dict):
                continue
            name = str(sp.get("item") or sp.get("name") or "").strip()
            if not name:
                continue
            items.append({
                "name": name,
                "item": name,
                "category": str(sp.get("category") or "未分类"),
                "score": _coerce_score(sp.get("score", sp.get("weight", 0))),
                "criteria": str(sp.get("full_score_criteria") or sp.get("criteria") or sp.get("description") or ""),
                "clause_no": str(sp.get("clause_no") or ""),
                "evidence_or_focus": str(sp.get("evidence_or_focus") or ""),
                "suggested_section": str(sp.get("suggested_section") or sp.get("response_section") or ""),
            })
        return items

    def _enrich_with_scoring_points(self, matrix_items: list[dict], scoring_points: list) -> list[dict]:
        sp_by_name: dict[str, dict] = {}
        for sp in scoring_points:
            if not isinstance(sp, dict):
                continue
            name = str(sp.get("item") or sp.get("name") or "").strip().lower()
            if name:
                sp_by_name[name] = sp

        enriched: list[dict] = []
        for item in matrix_items:
            if not isinstance(item, dict):
                continue
            copy_item = dict(item)
            name_key = str(copy_item.get("item") or copy_item.get("name") or "").strip().lower()
            sp = sp_by_name.get(name_key)
            if sp:
                if not copy_item.get("category") or copy_item.get("category") == "未分类":
                    copy_item["category"] = sp.get("category") or copy_item.get("category") or "未分类"
                if not copy_item.get("criteria"):
                    copy_item["criteria"] = sp.get("full_score_criteria") or sp.get("criteria") or ""
                if not copy_item.get("suggested_section") and not copy_item.get("response_section"):
                    copy_item["suggested_section"] = sp.get("suggested_section") or sp.get("response_section") or ""
                if not copy_item.get("evidence_or_focus"):
                    copy_item["evidence_or_focus"] = sp.get("evidence_or_focus") or ""
                if not copy_item.get("clause_no"):
                    copy_item["clause_no"] = sp.get("clause_no") or ""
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

    _STOP_WORDS = {"方案", "部分", "情况", "要求", "内容", "标准", "评分", "细则", "说明", "项目", "提供", "具有", "相关", "能力", "水平"}

    def _collect_section_titles(self, sections: list) -> list[str]:
        titles: list[str] = []
        for section in sections or []:
            if isinstance(section, str) and section.strip():
                titles.append(section.strip())
            elif isinstance(section, dict):
                title = str(section.get("title", "")).strip()
                if title:
                    titles.append(title)
                children = section.get("children") or []
                if isinstance(children, list) and children:
                    titles.extend(self._collect_section_titles(children))
        return titles

    def _find_matching_section(self, score_item: str, sections: list) -> str:
        if not score_item or not sections:
            return ""

        titles = self._collect_section_titles(sections)
        if not titles:
            return ""

        score_lower = score_item.strip().lower()

        # 1) 直接子串包含匹配
        for title in titles:
            tl = title.lower()
            if tl in score_lower or score_lower in tl:
                return title

        # 2) 中文分词关键词匹配（兼容无空格中文评分项，如"总体架构方案"匹配"总体技术架构设计方案"）
        tokens: list[str] = []
        try:
            import jieba

            tokens = [
                w.strip()
                for w in jieba.cut(score_lower)
                if len(w.strip()) >= 2 and w.strip() not in self._STOP_WORDS
            ]
        except Exception:
            tokens = [w for w in score_lower.split() if len(w) >= 2]

        if not tokens and len(score_lower) >= 2:
            tokens = [score_lower[i : i + 2] for i in range(len(score_lower) - 1) if score_lower[i : i + 2] not in self._STOP_WORDS]

        best_title = ""
        best_hits = 0
        for title in titles:
            tl = title.lower()
            hits = sum(1 for kw in tokens if kw in tl)
            if hits > best_hits:
                best_hits = hits
                best_title = title

        return best_title if best_hits >= 1 else ""
