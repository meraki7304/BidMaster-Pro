from __future__ import annotations

import json
import logging
from typing import Any

from core.skill_engine.base import Skill, SkillContext, SkillResult

logger = logging.getLogger(__name__)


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

BID_STRUCTURES = {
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
}


class StructureTemplateSkill(Skill):
    name = "structure_template"
    description = "标书5大结构模板生成"
    category = "generate"
    version = "1.0.0"
    triggers = ["结构模板", "标书结构", "投标函", "技术标", "商务标"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        structure_type = ctx.parameters.get("structure_type", "all")
        tender_text = ctx.parameters.get("tender_text", "")

        if structure_type == "all":
            selected = BID_STRUCTURES
        elif structure_type in BID_STRUCTURES:
            selected = {structure_type: BID_STRUCTURES[structure_type]}
        else:
            return SkillResult(success=False, error=f"未知结构类型: {structure_type}")

        result_structures = {}
        for key, struct in selected.items():
            sections = struct["sections"]
            if tender_text and len(tender_text) > 100:
                try:
                    sections = await self._customize_with_tender(sections, tender_text, ctx)
                except Exception as e:
                    logger.warning(f"定制化结构失败，使用默认: {e}")

            result_structures[key] = {
                "name": struct["name"],
                "sections": sections,
                "total_pages": sum(s.get("page_target", 0) for s in sections),
                "total_sections": len(sections),
            }

        total_pages = sum(v["total_pages"] for v in result_structures.values())
        total_sections = sum(v["total_sections"] for v in result_structures.values())

        return SkillResult(
            success=True,
            data={
                "structures": result_structures,
                "total_pages": total_pages,
                "total_sections": total_sections,
                "available_types": list(BID_STRUCTURES.keys()),
            },
        )

    async def _customize_with_tender(
        self, sections: list[dict], tender_text: str, ctx: SkillContext
    ) -> list[dict]:
        from services.check.skills._passage_matcher import select_relevant_passages

        focused_tender = select_relevant_passages(
            tender_text,
            keywords=["投标文件组成", "格式", "目录", "技术要求", "商务要求", "评分", "资格审查", "售后", "★", "▲"],
            budget=10000,
            include_starred=True,
        )
        section_titles = [s["title"] for s in sections]
        messages = [
            {
                "role": "system",
                "content": """你是标书结构优化专家。根据招标文件内容，调整标书结构模板：
1. 根据招标文件要求增删章节
2. 调整页数目标
3. 添加招标文件特别要求的章节

返回JSON格式的sections数组，每个元素包含id/title/level/page_target/content_hint字段。""",
            },
            {
                "role": "user",
                "content": f"默认结构: {json.dumps(section_titles, ensure_ascii=False)}\n\n招标文件关键内容:\n{focused_tender}",
            },
        ]

        result = await ctx.llm.collect_json(messages=messages, temperature=0.2)
        if result and isinstance(result, list):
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
