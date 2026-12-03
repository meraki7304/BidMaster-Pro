from __future__ import annotations

import html
import json
import re
from datetime import datetime
from typing import Any

from core.skill_engine.base import Skill, SkillContext, SkillResult

_CAMEL_TO_SNAKE_RE = re.compile(r"(?<!^)(?=[A-Z])")
_CJK_RE = re.compile(r"[\u4e00-\u9fff]")
_ESCAPED_PIPE_SPLIT_RE = re.compile(r"(?<!\\)\|")

_SEVERITY_LABELS: dict[str, str] = {
    "critical": "致命风险",
    "high": "高风险",
    "medium": "中风险",
    "low": "低风险",
}

_SEVERITY_SHORT_LABELS: dict[str, str] = {
    "critical": "致命",
    "high": "高",
    "medium": "中",
    "low": "低",
}

_RISK_CATEGORY_LABELS: dict[str, str] = {
    "exclusionary": "排他性条款",
    "biased_scoring": "倾向性评分",
    "unreasonable": "不合理要求",
    "compliance": "合规性风险",
}

# 嵌套对象字段排序权重：先定位/分类/标题/数值，后长描述/分析/建议
_FIELD_SORT_PRIORITY: dict[str, int] = {
    "seq": 0,
    "index": 0,
    "id": 0,
    "no": 0,
    "code": 0,
    "clause_number": 1,
    "clause_no": 1,
    "clause": 1,
    "section": 1,
    "chapter": 1,
    "location": 1,
    "type": 2,
    "risk_type": 2,
    "category": 2,
    "severity": 2,
    "risk_level": 2,
    "level": 2,
    "marker": 2,
    "name": 3,
    "title": 3,
    "topic": 3,
    "item": 3,
    "module": 3,
    "parameter": 3,
    "param": 3,
    "indicator": 3,
    "score": 4,
    "max_score": 4,
    "points": 4,
    "weight": 4,
    "value": 4,
    "amount": 4,
    "price": 4,
    "quantity": 4,
    "unit": 4,
    "description": 5,
    "desc": 5,
    "requirement": 5,
    "requirements": 5,
    "content": 5,
    "clause_content": 5,
    "criteria": 5,
    "scoring_criteria": 5,
    "full_score_criteria": 5,
    "standard": 5,
    "detail": 5,
    "details": 5,
    "specification": 5,
    "spec": 5,
    "condition": 5,
    "conditions": 5,
    "rule": 5,
    "rules": 5,
    "scope": 5,
    "is_disqualification": 6,
    "is_redline": 6,
    "mandatory": 6,
    "is_mandatory": 6,
    "required": 6,
    "status": 6,
    "evidence": 7,
    "evidence_required": 7,
    "evidence_or_focus": 7,
    "proof": 7,
    "materials": 7,
    "deadline": 7,
    "deadline_or_location": 7,
    "date": 7,
    "time": 7,
    "period": 7,
    "duration": 7,
    "analysis": 8,
    "reason": 8,
    "impact": 8,
    "consequence": 8,
    "legal_basis": 8,
    "basis": 8,
    "suggestion": 9,
    "action_suggestion": 9,
    "recommendation": 9,
    "mitigation": 9,
    "negotiation_points": 9,
    "response_section": 9,
    "suggested_section": 9,
    "remark": 10,
    "remarks": 10,
    "note": 10,
    "notes": 10,
    "source": 10,
    "source_quote": 10,
    "quote": 10,
    "reference": 10,
}

# 针对特定父字段的子列语义化表头
_CONTEXT_KEY_LABELS: dict[str, dict[str, str]] = {
    "potential_risks": {
        "type": "风险类型",
        "risk_type": "风险类型",
        "description": "风险描述",
        "desc": "风险描述",
    },
    "disqualification_clauses": {
        "clause_number": "条款号",
        "clause_no": "条款号",
        "clause": "条款号",
        "description": "废标情形描述",
        "desc": "废标情形描述",
    },
    "scoring_items": {
        "name": "评分项",
        "description": "评分标准说明",
        "desc": "评分标准说明",
        "score": "分值",
        "category": "类别",
    },
}

_CN_LABELS: dict[str, str] = {
    # 15 维度顶层字段
    "project_name": "项目名称",
    "project_code": "项目编号",
    "lot_no": "标段/包号",
    "procurement_method": "采购方式",
    "budget_amount": "预算金额",
    "max_limit_price": "最高限价/控制价",
    "procurement_unit": "采购单位",
    "agency_name": "招标代理机构",
    "delivery_period": "工期/交货期/服务期",
    "project_location": "实施/交货地点",
    "sme_policy": "中小企业扶持政策",
    "consortium_allowed": "联合体要求",
    "import_allowed": "进口产品要求",
    "site_survey": "现场踏勘/答疑",
    "project_overview": "项目概况",
    "unit_name": "单位名称",
    "address": "单位地址",
    "contact_person": "联系人",
    "contact_phone": "联系电话",
    "supervisor_dept": "主管部门",
    "qualification_level": "资质等级",
    "registered_capital": "注册资金",
    "performance_requirement": "业绩要求",
    "personnel_requirement": "人员要求",
    "equipment_requirement": "设备要求",
    "other_requirements": "其他资格要求",
    "procurement_items": "采购标的/货物清单",
    "technical_parameters": "主要技术参数",
    "technical_standards": "技术标准/规范",
    "deliverables": "交付物清单",
    "team_requirements": "团队与人员要求",
    "sla_and_training": "培训与售后运维SLA",
    "service_requirements": "服务要求",
    "acceptance_criteria": "验收标准",
    "mandatory_params": "★▲强制性参数",
    "evaluation_method": "评标方法",
    "business_weight": "商务分权重",
    "technical_weight": "技术分权重",
    "price_weight": "价格分权重",
    "scoring_items": "评分细则",
    "substantive_requirements": "实质性要求",
    "mandatory_conditions": "强制性条件",
    "disqualification_clauses": "废标条款",
    "amount": "保证金金额",
    "payment_method": "缴纳形式",
    "deadline": "截止时间",
    "refund_conditions": "退还条件",
    "performance_bond": "履约保证金",
    "agency_fee": "招标代理服务费",
    "opening_time": "开标时间",
    "opening_location": "开标地点",
    "bid_validity": "投标有效期",
    "copies_and_sealing": "份数与分册装订要求",
    "sample_or_demo": "样品/演示/述标要求",
    "sealing_requirements": "密封要求",
    "submission_method": "递交方式",
    "submission_deadline": "投标截止时间",
    "method": "评标方法",
    "committee_composition": "评标委员会组成",
    "evaluation_process": "评标流程",
    "qualification_score": "企业资质评分",
    "performance_score": "业绩评分",
    "financial_score": "财务状况评分",
    "reputation_score": "信誉评分",
    "other_items": "其他商务评分项",
    "payment_terms": "付款方式",
    "delivery_and_schedule": "交货/服务进度要求",
    "breach_liability": "违约责任",
    "warranty_period": "质保期",
    "acceptance_standard": "验收标准",
    "ip_and_confidentiality": "知识产权与保密条款",
    "dispute_resolution": "争议解决方式",
    "exclusivity_clauses": "排他性条款",
    "biased_scoring": "倾向性评分",
    "unreasonable_requirements": "不合理要求",
    "potential_risks": "潜在风险",
    "potential_competitors": "潜在竞争对手",
    "market_pattern": "市场格局",
    "competitive_advantages": "竞争优势点",
    "announcement_date": "公告日期",
    "clarification_deadline": "答疑/澄清截止日期",
    "bid_deadline": "投标截止日期",
    "opening_date": "开标日期",
    "contract_signing_date": "合同签订日期",
    "buyer_contact_person": "采购人联系人",
    "buyer_contact_info": "采购人联系方式",
    "agency_contact_person": "代理机构联系人",
    "agency_contact_info": "代理机构联系方式",
    "technical_contact_person": "技术联系人",
    "technical_contact_info": "技术联系方式",
    # 历史 / LLM 常见变体顶层字段
    "other_fields": "其他信息",
    "procurement_unit_name": "采购单位名称",
    "procurement_unit_address": "采购单位地址",
    "contact_information": "联系电话",
    "principal_department": "主管部门",
    "bid_bond_amount": "保证金金额",
    "bid_bond_payment_form": "缴纳形式",
    "bid_bond_deadline": "缴纳截止时间",
    "bid_bond_refund_conditions": "退还条件",
    "bid_opening_time": "开标时间",
    "bid_opening_location": "开标地点",
    "ca_certificate": "CA证书要求",
    "non_compliance_will_be_disqualified": "废标条款",
    "market_market_pattern": "市场格局",
    "procuring_entity_contact_person": "采购人联系人",
    "procuring_entity_contact_info": "采购人联系方式",
    # 通用嵌套对象子字段
    "id": "编号",
    "seq": "序号",
    "index": "序号",
    "no": "编号",
    "code": "编号",
    "clause": "条款号",
    "clause_no": "条款号",
    "clause_number": "条款号",
    "section": "章节",
    "chapter": "章节",
    "location": "条款位置",
    "page": "页码",
    "source": "来源",
    "reference": "参考依据",
    "module": "模块/设备",
    "item": "项目/条款",
    "type": "类型",
    "risk_type": "风险类型",
    "category": "类别",
    "level": "级别",
    "severity": "严重程度",
    "risk_level": "风险等级",
    "overall_risk_level": "综合风险等级",
    "priority": "优先级",
    "marker": "标记",
    "tag": "标签",
    "status": "状态",
    "mandatory": "是否强制",
    "is_mandatory": "是否强制",
    "is_disqualification": "是否废标",
    "is_redline": "是否红线",
    "required": "是否必需",
    "name": "名称",
    "title": "标题",
    "topic": "主题",
    "label": "标签",
    "subject": "主题",
    "key": "项目",
    "parameter": "参数",
    "param": "参数",
    "indicator": "指标",
    "metric": "指标",
    "score": "分值",
    "max_score": "满分",
    "points": "分值",
    "weight": "权重",
    "value": "数值/结论",
    "price": "价格",
    "budget": "预算",
    "quantity": "数量",
    "count": "数量",
    "unit": "单位",
    "ratio": "比例",
    "rate": "比例/费率",
    "percentage": "百分比",
    "formula": "计算公式",
    "total_score": "总分",
    "description": "描述",
    "desc": "描述",
    "detail": "详细说明",
    "details": "详细说明",
    "content": "内容",
    "clause_content": "条款原文",
    "requirement": "具体要求",
    "requirements": "具体要求",
    "specification": "规格要求",
    "spec": "规格",
    "standard": "标准",
    "criteria": "评判标准",
    "scoring_criteria": "评分标准",
    "full_score_criteria": "满分评判细则",
    "condition": "条件",
    "conditions": "条件",
    "scope": "范围",
    "rule": "规则",
    "rules": "规则",
    "source_quote": "原文摘录",
    "quote": "原文摘录",
    "evidence": "证明材料",
    "evidence_required": "所需证明材料",
    "evidence_or_focus": "得分抓手/佐证",
    "proof": "证明材料",
    "document": "材料要求",
    "materials": "材料要求",
    "analysis": "分析说明",
    "reason": "原因",
    "impact": "影响",
    "consequence": "不满足后果",
    "legal_basis": "法律依据",
    "basis": "依据",
    "suggestion": "应对建议",
    "action_suggestion": "应对建议",
    "recommendation": "建议",
    "mitigation": "缓解措施",
    "negotiation_points": "质疑/澄清要点",
    "response_section": "建议应答章节",
    "suggested_section": "建议应答章节",
    "remark": "备注",
    "remarks": "备注",
    "note": "备注",
    "notes": "备注",
    "date": "日期",
    "time": "时间",
    "deadline_or_location": "时间节点/地点",
    "period": "期限",
    "duration": "周期",
    "step": "步骤",
    "stage": "阶段",
    "phase": "阶段",
    "process": "流程",
    "role": "角色",
    "person": "人员",
    "contact": "联系人",
    "phone": "联系电话",
    "email": "电子邮箱",
    "department": "部门",
    "organization": "单位/机构",
    "company": "单位/企业",
    "other": "其他",
}


def _to_snake_key(key: str) -> str:
    cleaned = str(key).strip()
    if not cleaned:
        return ""
    snake = _CAMEL_TO_SNAKE_RE.sub("_", cleaned)
    snake = re.sub(r"[\s\-]+", "_", snake)
    snake = re.sub(r"_+", "_", snake).strip("_").lower()
    return snake


def _is_empty_val(value: Any) -> bool:
    if value is None:
        return True
    if isinstance(value, str):
        return value.strip() == ""
    if isinstance(value, (list, dict, tuple, set)):
        return len(value) == 0
    return False


def _severity_label(value: Any) -> str:
    raw = str(value or "").strip()
    if not raw:
        return ""
    return _SEVERITY_LABELS.get(raw.lower(), raw)


def _severity_short_label(value: Any) -> str:
    raw = str(value or "").strip()
    if not raw:
        return ""
    return _SEVERITY_SHORT_LABELS.get(raw.lower(), raw)


def _risk_category_label(value: Any) -> str:
    raw = str(value or "").strip()
    if not raw:
        return ""
    return _RISK_CATEGORY_LABELS.get(raw.lower(), raw)


def _order_dict_keys(keys: list[str]) -> list[str]:
    indexed = list(enumerate(keys))
    indexed.sort(key=lambda pair: (_FIELD_SORT_PRIORITY.get(_to_snake_key(pair[1]), 50), pair[0]))
    return [k for _, k in indexed]


def _key_display_name(key: str, context_key: str | None = None) -> str:
    raw = str(key).strip()
    if not raw:
        return raw

    snake = _to_snake_key(raw)
    if context_key:
        ctx_map = _CONTEXT_KEY_LABELS.get(_to_snake_key(context_key), {})
        if raw in ctx_map:
            return ctx_map[raw]
        if snake in ctx_map:
            return ctx_map[snake]

    if raw in _CN_LABELS:
        return _CN_LABELS[raw]
    if snake in _CN_LABELS:
        return _CN_LABELS[snake]
    if raw.lower() in _CN_LABELS:
        return _CN_LABELS[raw.lower()]
    if _CJK_RE.search(raw):
        return raw
    return raw


def _format_scalar_value(value: Any, key_hint: str | None = None) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return "是" if value else "否"
    text = str(value).strip()
    if not text:
        return ""
    if key_hint:
        norm_hint = _to_snake_key(key_hint)
        if norm_hint in ("severity", "risk_level", "overall_risk_level"):
            return _severity_label(text)
        if norm_hint in ("category", "risk_category"):
            return _risk_category_label(text)
    return text


def _format_inline_value(value: Any, key_hint: str | None = None, context_key: str | None = None) -> str:
    """将任意标量/嵌套列表/嵌套字典格式化为自然中文单行文本，避免输出英文键或 Python repr。"""
    if _is_empty_val(value):
        return ""
    if isinstance(value, dict):
        visible_items = [
            (k, v)
            for k, v in value.items()
            if not str(k).startswith("_") and not _is_empty_val(v)
        ]
        if not visible_items:
            return ""
        ordered_keys = _order_dict_keys([k for k, _ in visible_items])
        item_map = dict(visible_items)
        if len(ordered_keys) == 1:
            only_k = ordered_keys[0]
            return _format_inline_value(item_map[only_k], key_hint=only_k, context_key=context_key)
        parts: list[str] = []
        for k in ordered_keys:
            formatted = _format_inline_value(item_map[k], key_hint=k, context_key=context_key)
            if formatted:
                parts.append(f"{_key_display_name(k, context_key=context_key)}：{formatted}")
        return "；".join(parts)
    if isinstance(value, list):
        parts = [
            _format_inline_value(item, key_hint=key_hint, context_key=context_key)
            for item in value
            if not _is_empty_val(item)
        ]
        parts = [p for p in parts if p]
        return "；".join(parts)
    return _format_scalar_value(value, key_hint=key_hint)


def _md_cell(value: Any, key_hint: str | None = None, context_key: str | None = None) -> str:
    """安全转义 Markdown 表格单元格内容。"""
    if value is None:
        return ""
    if isinstance(value, (dict, list)):
        text = _format_inline_value(value, key_hint=key_hint, context_key=context_key)
    else:
        text = _format_scalar_value(value, key_hint=key_hint)
    return text.replace("\r\n", " ").replace("\n", " ").replace("|", "\\|").strip()


def _format_source_ref(source: Any) -> str:
    """将条目的 source 元数据格式化为可读的来源文件名与页码说明。"""
    if not isinstance(source, dict):
        return ""
    file_name = str(source.get("file_name") or "").strip()
    page = source.get("page")
    page_no: int | None = None
    if page is not None:
        try:
            n = int(page)
            if n > 0:
                page_no = n
        except (TypeError, ValueError):
            page_no = None
    if file_name and page_no is not None:
        return f"{file_name} · 第{page_no}页"
    if file_name:
        return file_name
    if page_no is not None:
        return f"第{page_no}页"
    return ""


def _build_md_table(headers: list[str], rows: list[list[Any]]) -> list[str]:
    out = [
        "| " + " | ".join(_md_cell(h) for h in headers) + " |",
        "| " + " | ".join("---" for _ in headers) + " |",
    ]
    for row in rows:
        out.append("| " + " | ".join(_md_cell(cell) for cell in row) + " |")
    return out


class InterpretExportSkill(Skill):
    name = "interpret_export"
    description = "解读报告导出(I-08): 生成结构化解读报告(Markdown/HTML/JSON)"
    category = "interpret"
    version = "2.1.0"
    triggers = ["解读导出", "解读报告", "导出解读"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        interpret_data = ctx.parameters.get("interpret_data", {})
        format_type = ctx.parameters.get("format", "markdown")
        project_name = ctx.parameters.get("project_name", "未命名项目")

        if not interpret_data:
            return SkillResult(success=False, error="解读数据为空")

        unpacked = self._unpack_payload(interpret_data)

        if format_type == "markdown":
            content = self._to_markdown(unpacked, project_name)
        elif format_type == "html":
            content = self._to_html(unpacked, project_name)
        elif format_type == "json":
            content = json.dumps(unpacked, ensure_ascii=False, indent=2)
        else:
            content = self._to_markdown(unpacked, project_name)

        return SkillResult(
            success=True,
            data={
                "content": content,
                "format": format_type,
                "size": len(content.encode("utf-8")),
                "generated_at": datetime.now().isoformat(),
            },
        )

    def _unpack_payload(self, data: Any) -> dict[str, Any]:
        """兼容新复合结构（含 key_points/scoring_matrix/risk_flags/dimensions）与旧纯 dimensions 字典，并过滤 '_' 内部键。"""
        if not isinstance(data, dict):
            return {"dimensions": {}, "key_points": None, "scoring_matrix": None, "risk_flags": None}

        is_composite = any(
            k in data for k in ("dimensions", "key_points", "scoring_matrix", "risk_flags", "risks", "risk_alerts")
        )
        raw_dims = data.get("dimensions") if isinstance(data.get("dimensions"), dict) else (
            {} if is_composite else data
        )

        embedded_kp = (
            raw_dims.get("_key_points")
            if isinstance(raw_dims, dict) and isinstance(raw_dims.get("_key_points"), dict)
            else None
        )
        clean_dims = {
            k: v for k, v in raw_dims.items() if not str(k).startswith("_")
        } if isinstance(raw_dims, dict) else {}

        key_points = data.get("key_points") if isinstance(data.get("key_points"), dict) else embedded_kp
        scoring_matrix = data.get("scoring_matrix") if isinstance(data.get("scoring_matrix"), dict) else None
        risk_flags = data.get("risk_flags") if isinstance(data.get("risk_flags"), dict) else None
        if risk_flags is None:
            fallback_risks = data.get("risks") or data.get("risk_alerts")
            if isinstance(fallback_risks, list) and fallback_risks:
                risk_flags = {"risks": fallback_risks}

        return {
            "dimensions": clean_dims,
            "key_points": key_points,
            "scoring_matrix": scoring_matrix,
            "risk_flags": risk_flags,
        }

    def _render_dimension_list(
        self,
        lines: list[str],
        items: list[Any],
        *,
        display_key: str | None = None,
        context_key: str | None = None,
    ) -> bool:
        """渲染 15 维度中的列表字段；同构对象数组转 Markdown 表格，其他转中文化列表。"""
        non_empty = [item for item in items if not _is_empty_val(item)]
        if not non_empty:
            return False

        # 检测是否为结构化对象数组，优先用中文表头表格展示，避免出现 "description: ... | type: ..."
        dict_items: list[dict[str, Any]] = []
        all_dicts = True
        for item in non_empty:
            if not isinstance(item, dict):
                all_dicts = False
                break
            cleaned = {
                k: v for k, v in item.items()
                if not str(k).startswith("_") and not _is_empty_val(v)
            }
            if cleaned:
                dict_items.append(cleaned)

        if all_dicts and dict_items:
            seen_cols: list[str] = []
            for d in dict_items:
                for k in d.keys():
                    if k not in seen_cols:
                        seen_cols.append(k)
            ordered_cols = _order_dict_keys(seen_cols)

            if 2 <= len(ordered_cols) <= 6:
                if lines and lines[-1] != "":
                    lines.append("")
                if display_key:
                    lines.append(f"#### {display_key}")
                    lines.append("")
                headers = ["序号"] + [self._key_display_name(c, context_key=context_key) for c in ordered_cols]
                rows = [
                    [idx] + [
                        _format_inline_value(d.get(c), key_hint=c, context_key=context_key)
                        for c in ordered_cols
                    ]
                    for idx, d in enumerate(dict_items, 1)
                ]
                lines.extend(_build_md_table(headers, rows))
                lines.append("")
                return True

        # 普通列表或单字段/宽对象列表
        if display_key:
            lines.append(f"- **{display_key}**:")
        indent = "  " if display_key else ""
        for item in non_empty:
            if isinstance(item, dict):
                visible = {
                    k: v for k, v in item.items()
                    if not str(k).startswith("_") and not _is_empty_val(v)
                }
                if not visible:
                    continue
                ordered = _order_dict_keys(list(visible.keys()))
                if len(ordered) == 1:
                    only_k = ordered[0]
                    val_str = _format_inline_value(visible[only_k], key_hint=only_k, context_key=context_key)
                    if val_str:
                        lines.append(f"{indent}- {val_str}")
                else:
                    parts = []
                    for k in ordered:
                        val_str = _format_inline_value(visible[k], key_hint=k, context_key=context_key)
                        if val_str:
                            label = self._key_display_name(k, context_key=context_key)
                            parts.append(f"**{label}**：{val_str}")
                    if parts:
                        lines.append(f"{indent}- " + "；".join(parts))
            else:
                val_str = _format_inline_value(item, key_hint=context_key, context_key=context_key)
                if val_str:
                    lines.append(f"{indent}- {val_str}")
        return True

    def _to_markdown(self, data: dict, project_name: str) -> str:
        # 兼容直接传入未解包 dict 的单元测试调用
        unpacked = (
            data
            if set(data.keys()) == {"dimensions", "key_points", "scoring_matrix", "risk_flags"}
            else self._unpack_payload(data)
        )
        clean_dims: dict = unpacked["dimensions"]
        key_points: dict | None = unpacked["key_points"]
        scoring_matrix: dict | None = unpacked["scoring_matrix"]
        risk_flags: dict | None = unpacked["risk_flags"]

        lines: list[str] = [
            "# 招标文件全量重点解读报告",
            "",
            f"**项目名称**: {project_name}",
            f"**生成时间**: {datetime.now().strftime('%Y-%m-%d %H:%M:%S')}",
            "",
        ]

        # ------------------------------------------------------------------
        # 一、重点提炼总览与六大类具体要点表
        # ------------------------------------------------------------------
        lines.append("## 一、重点提炼总览与六大类具体要点表")
        lines.append("")
        if isinstance(key_points, dict) and key_points:
            summary = key_points.get("summary") or {}
            lines.extend(_build_md_table(
                ["核心指标", "数量 / 统计"],
                [
                    ["提炼总要点数", summary.get("total_points", 0)],
                    ["★ 实质性/废标技术参数", summary.get("star_mandatory_count", 0)],
                    ["▲ 重要技术参数", summary.get("triangle_important_count", 0)],
                    ["资格门槛与废标红线", summary.get("disqualification_count", 0)],
                    ["评分细则项数 / 总分", f"{summary.get('scoring_items_count', 0)} 项 / {summary.get('total_score', 0)} 分"],
                    ["排他与高风险预警项", summary.get("high_risk_count", 0)],
                ],
            ))
            lines.append("")

            # 1.1 ★/▲ 技术与服务具体参数
            mt = key_points.get("mandatory_technical") or []
            if mt:
                lines.append("### 1.1 ★/▲ 技术与服务具体参数")
                lines.append("")
                level_label = {"star": "★ 实质性", "triangle": "▲ 重要", "normal": "一般"}
                rows = [
                    [
                        item.get("id", ""),
                        level_label.get(str(item.get("level", "normal")).lower(), item.get("marker", "")),
                        item.get("clause_no", ""),
                        item.get("module", ""),
                        item.get("requirement", ""),
                        item.get("evidence_required", ""),
                        _format_source_ref(item.get("source")),
                    ]
                    for item in mt
                    if isinstance(item, dict)
                ]
                lines.extend(_build_md_table(["编号", "级别", "条款号", "模块/设备", "具体技术与服务指标要求", "所需证明材料", "来源出处"], rows))
                lines.append("")

            # 1.2 资格门槛与废标红线
            qr = key_points.get("qualification_redlines") or []
            if qr:
                lines.append("### 1.2 资格门槛与废标红线")
                lines.append("")
                rows = [
                    [
                        item.get("id", ""),
                        item.get("clause_no", ""),
                        item.get("category", ""),
                        "是（废标红线）" if item.get("is_disqualification") else "否",
                        item.get("requirement", ""),
                        item.get("evidence_required", ""),
                        item.get("consequence", ""),
                        _format_source_ref(item.get("source")),
                    ]
                    for item in qr
                    if isinstance(item, dict)
                ]
                lines.extend(_build_md_table(["编号", "条款号", "类别", "是否废标", "具体要求", "佐证材料", "不满足后果", "来源出处"], rows))
                lines.append("")

            # 1.3 评分细则得分点拆解
            sp = key_points.get("scoring_points") or []
            if sp:
                lines.append("### 1.3 评分细则得分点拆解")
                lines.append("")
                rows = [
                    [
                        item.get("id", ""),
                        item.get("clause_no", ""),
                        item.get("category", ""),
                        item.get("item", ""),
                        item.get("score", 0),
                        item.get("full_score_criteria", ""),
                        item.get("evidence_or_focus", ""),
                        item.get("suggested_section", ""),
                        _format_source_ref(item.get("source")),
                    ]
                    for item in sp
                    if isinstance(item, dict)
                ]
                lines.extend(_build_md_table(["编号", "条款号", "类别", "评分项", "分值", "满分评判细则", "得分抓手/佐证", "建议应答章节", "来源出处"], rows))
                lines.append("")

            # 1.4 商务报价与合同硬指标
            cc = key_points.get("commercial_contract") or []
            if cc:
                lines.append("### 1.4 商务报价与合同硬指标")
                lines.append("")
                rows = [
                    [
                        item.get("id", ""),
                        item.get("clause_no", ""),
                        item.get("topic", ""),
                        item.get("value", ""),
                        item.get("detail", ""),
                        "红线" if item.get("is_redline") else "常规",
                        _format_source_ref(item.get("source")),
                    ]
                    for item in cc
                    if isinstance(item, dict)
                ]
                lines.extend(_build_md_table(["编号", "条款号", "主题", "核心数值/结论", "具体规则说明", "红线属性", "来源出处"], rows))
                lines.append("")

            # 1.5 签署封装与递交硬性要求
            sf = key_points.get("submission_format") or []
            if sf:
                lines.append("### 1.5 签署封装与递交硬性要求")
                lines.append("")
                rows = [
                    [
                        item.get("id", ""),
                        item.get("clause_no", ""),
                        item.get("topic", ""),
                        item.get("requirement", ""),
                        item.get("deadline_or_location", ""),
                        _format_source_ref(item.get("source")),
                    ]
                    for item in sf
                    if isinstance(item, dict)
                ]
                lines.extend(_build_md_table(["编号", "条款号", "主题", "硬性要求", "时间节点/地点", "来源出处"], rows))
                lines.append("")

            # 1.6 排他倾向风险与质疑澄清要点
            rc = key_points.get("risk_clarification") or []
            if rc:
                lines.append("### 1.6 排他倾向风险与质疑澄清要点")
                lines.append("")
                rows = [
                    [
                        item.get("id", ""),
                        item.get("clause_no", ""),
                        _risk_category_label(item.get("category", "")),
                        _severity_short_label(item.get("severity", "medium")),
                        item.get("clause_content", ""),
                        item.get("analysis", ""),
                        item.get("action_suggestion", ""),
                        _format_source_ref(item.get("source")),
                    ]
                    for item in rc
                    if isinstance(item, dict)
                ]
                lines.extend(_build_md_table(["编号", "条款号", "风险类别", "严重程度", "问题条款原文", "倾向性分析", "应对/质疑澄清要点", "来源出处"], rows))
                lines.append("")
        else:
            lines.append("> 暂未生成重点提炼数据（可点击「单独刷新重点提炼」补充 6 大类具体要点）。")
            lines.append("")

        # ------------------------------------------------------------------
        # 二、评分矩阵明细表
        # ------------------------------------------------------------------
        lines.append("## 二、评分矩阵明细表")
        lines.append("")
        matrix_rows = scoring_matrix.get("rows", []) if isinstance(scoring_matrix, dict) else []
        if matrix_rows:
            total_score = scoring_matrix.get("total_score", 0)
            cat_scores = scoring_matrix.get("category_scores") or {}
            cat_summary = "，".join(f"{k}: {v}分" for k, v in cat_scores.items()) if isinstance(cat_scores, dict) else ""
            lines.append(f"- **评分项总数**: {len(matrix_rows)} 项，**总分**: {total_score} 分" + (f"（{cat_summary}）" if cat_summary else ""))
            lines.append("")
            rows = [
                [
                    r.get("seq", idx),
                    r.get("category", ""),
                    r.get("item", ""),
                    r.get("score", 0),
                    r.get("criteria", ""),
                    r.get("evidence_or_focus", ""),
                    r.get("response_section", ""),
                    _format_source_ref(r.get("source")),
                ]
                for idx, r in enumerate(matrix_rows, 1)
                if isinstance(r, dict)
            ]
            lines.extend(_build_md_table(["序号", "类别", "评分项", "分值", "评分标准", "得分抓手/佐证", "建议应答章节", "来源出处"], rows))
            lines.append("")
        else:
            lines.append("> 暂无评分矩阵明细数据。")
            lines.append("")

        # ------------------------------------------------------------------
        # 三、风险预警与质疑建议
        # ------------------------------------------------------------------
        lines.append("## 三、风险预警与质疑建议")
        lines.append("")
        risk_list = risk_flags.get("risks", []) if isinstance(risk_flags, dict) else []
        if risk_list:
            overall = risk_flags.get("overall_risk_level") if isinstance(risk_flags, dict) else None
            if overall:
                lines.append(f"- **综合风险等级**: {_severity_label(overall)}（共 {len(risk_list)} 项风险条款）")
            recs = risk_flags.get("actionable_recommendations") if isinstance(risk_flags, dict) else None
            if isinstance(recs, list) and recs:
                lines.append("- **核心应对建议**:")
                for rec in recs:
                    rec_text = _format_inline_value(rec)
                    if rec_text:
                        lines.append(f"  - {rec_text}")
            lines.append("")
            for risk in risk_list:
                if not isinstance(risk, dict):
                    continue
                severity = str(risk.get("severity", "medium")).lower()
                severity_icon = {"critical": "🔴", "high": "🟠", "medium": "🟡", "low": "🟢"}.get(severity, "⚪")
                lines.append(f"### {severity_icon} {risk.get('title', '风险项')}")
                lines.append("")
                if risk.get("severity"):
                    lines.append(f"- **风险等级**: {_severity_label(risk.get('severity'))}")
                if risk.get("category"):
                    lines.append(f"- **类别**: {_risk_category_label(risk.get('category'))}")
                if risk.get("location"):
                    lines.append(f"- **位置**: {_format_inline_value(risk.get('location'))}")
                src_ref = _format_source_ref(risk.get("source"))
                if src_ref:
                    lines.append(f"- **来源出处**: {src_ref}")
                if risk.get("content"):
                    lines.append(f"- **原文**: {_format_inline_value(risk.get('content'))}")
                if risk.get("analysis"):
                    lines.append(f"- **分析**: {_format_inline_value(risk.get('analysis'))}")
                if risk.get("legal_basis"):
                    lines.append(f"- **依据**: {_format_inline_value(risk.get('legal_basis'))}")
                if risk.get("suggestion"):
                    lines.append(f"- **应对建议**: {_format_inline_value(risk.get('suggestion'))}")
                if risk.get("negotiation_points"):
                    lines.append(f"- **质疑/澄清要点**: {_format_inline_value(risk.get('negotiation_points'))}")
                lines.append("")
        else:
            lines.append("> 暂未发现显著排他或违规风险预警项。")
            lines.append("")

        # ------------------------------------------------------------------
        # 四、15维度全景信息
        # ------------------------------------------------------------------
        lines.append("## 四、15维度全景信息")
        lines.append("")
        if isinstance(clean_dims, dict) and clean_dims:
            for dim_id, dim_data in clean_dims.items():
                if str(dim_id).startswith("_"):
                    continue
                dim_name = self._dimension_display_name(dim_id)
                lines.append(f"### {dim_name}")
                lines.append("")

                if isinstance(dim_data, dict):
                    if dim_data.get("error"):
                        lines.append(f"> 解读失败: {dim_data['error']}")
                        lines.append("")
                        continue
                    has_any = False
                    for key, value in dim_data.items():
                        if str(key).startswith("_") or _is_empty_val(value):
                            continue
                        display_key = self._key_display_name(key)
                        if isinstance(value, list):
                            if self._render_dimension_list(
                                lines,
                                value,
                                display_key=display_key,
                                context_key=key,
                            ):
                                has_any = True
                        elif isinstance(value, dict):
                            visible_sub = [
                                (k, v) for k, v in value.items()
                                if not str(k).startswith("_") and not _is_empty_val(v)
                            ]
                            if not visible_sub:
                                continue
                            has_any = True
                            lines.append(f"- **{display_key}**:")
                            for k in _order_dict_keys([sk for sk, _ in visible_sub]):
                                sub_val = dict(visible_sub)[k]
                                formatted = _format_inline_value(sub_val, key_hint=k, context_key=key)
                                if formatted:
                                    lines.append(f"  - **{self._key_display_name(k, context_key=key)}**: {formatted}")
                        else:
                            formatted = _format_scalar_value(value, key_hint=key)
                            if formatted:
                                has_any = True
                                lines.append(f"- **{display_key}**: {formatted}")
                    if not has_any:
                        lines.append("- （未提及）")
                    if lines and lines[-1] != "":
                        lines.append("")
                elif isinstance(dim_data, list):
                    if not self._render_dimension_list(lines, dim_data, context_key=dim_id):
                        lines.append("- （未提及）")
                    if lines and lines[-1] != "":
                        lines.append("")
        else:
            lines.append("> 暂无 15 维度全景信息。")
            lines.append("")

        lines.append("---")
        lines.append("*报告由 BidMaster Pro 自动生成*")
        return "\n".join(lines)

    @staticmethod
    def _inline_md_to_html(text: str) -> str:
        escaped = html.escape(text)
        escaped = re.sub(r"\*\*(.+?)\*\*", r"<strong>\1</strong>", escaped)
        escaped = re.sub(r"\*(.+?)\*", r"<em>\1</em>", escaped)
        return escaped

    @staticmethod
    def _split_md_table_row(row_text: str) -> list[str]:
        inner = row_text.strip()
        if inner.startswith("|"):
            inner = inner[1:]
        if inner.endswith("|"):
            inner = inner[:-1]
        return [c.strip().replace("\\|", "|") for c in _ESCAPED_PIPE_SPLIT_RE.split(inner)]

    def _to_html(self, data: dict, project_name: str) -> str:
        md_content = self._to_markdown(data, project_name)
        safe_title = html.escape(project_name)

        html_parts = [
            "<!DOCTYPE html>",
            "<html><head><meta charset='utf-8'>",
            f"<title>招标文件解读报告 - {safe_title}</title>",
            "<style>",
            "body { font-family: 'Microsoft YaHei', 'PingFang SC', sans-serif; max-width: 1120px; margin: 0 auto; padding: 24px; color: #1f2937; line-height: 1.6; }",
            "h1 { color: #1a56db; border-bottom: 2px solid #1a56db; padding-bottom: 10px; }",
            "h2 { color: #111827; margin-top: 28px; border-left: 4px solid #1a56db; padding-left: 12px; background: #f8fafc; padding-top: 6px; padding-bottom: 6px; }",
            "h3 { color: #374151; margin-top: 18px; }",
            "h4 { color: #1e40af; margin-top: 14px; margin-bottom: 6px; font-size: 14px; }",
            "table { border-collapse: collapse; width: 100%; margin: 12px 0; font-size: 13px; }",
            "th, td { border: 1px solid #d1d5db; padding: 8px 10px; text-align: left; vertical-align: top; word-break: break-word; }",
            "th { background: #eff6ff; color: #1e3a8a; font-weight: 600; }",
            "tr:nth-child(even) td { background: #fafafa; }",
            "blockquote { border-left: 4px solid #f59e0b; background: #fffbeb; padding: 8px 16px; margin: 8px 0; color: #92400e; }",
            "ul { margin: 6px 0 12px 0; padding-left: 22px; }",
            "ul ul { margin: 4px 0 6px 0; }",
            "li { margin: 3px 0; }",
            "hr { border: none; border-top: 1px solid #e5e7eb; margin: 24px 0; }",
            "</style></head><body>",
        ]

        raw_lines = md_content.split("\n")
        i = 0
        n = len(raw_lines)
        ul_depth = 0
        li_open_at_depth: list[bool] = []

        def _set_ul_depth(target: int) -> None:
            nonlocal ul_depth
            while ul_depth < target:
                html_parts.append("<ul>")
                li_open_at_depth.append(False)
                ul_depth += 1
            while ul_depth > target:
                if li_open_at_depth.pop():
                    html_parts.append("</li>")
                html_parts.append("</ul>")
                ul_depth -= 1

        while i < n:
            line = raw_lines[i]
            stripped = line.strip()

            # Markdown 表格解析
            if stripped.startswith("|") and stripped.endswith("|") and i + 1 < n:
                next_s = raw_lines[i + 1].strip()
                if next_s.startswith("|") and re.match(r"^\|[\s:\-|]+\|$", next_s):
                    _set_ul_depth(0)
                    headers = self._split_md_table_row(stripped)
                    html_parts.append("<table><thead><tr>" + "".join(
                        f"<th>{self._inline_md_to_html(h)}</th>" for h in headers
                    ) + "</tr></thead><tbody>")
                    i += 2
                    while i < n:
                        row_s = raw_lines[i].strip()
                        if not (row_s.startswith("|") and row_s.endswith("|")):
                            break
                        cells = self._split_md_table_row(row_s)
                        html_parts.append("<tr>" + "".join(
                            f"<td>{self._inline_md_to_html(c)}</td>" for c in cells
                        ) + "</tr>")
                        i += 1
                    html_parts.append("</tbody></table>")
                    continue

            if stripped.startswith("# "):
                _set_ul_depth(0)
                html_parts.append(f"<h1>{self._inline_md_to_html(stripped[2:])}</h1>")
            elif stripped.startswith("## "):
                _set_ul_depth(0)
                html_parts.append(f"<h2>{self._inline_md_to_html(stripped[3:])}</h2>")
            elif stripped.startswith("### "):
                _set_ul_depth(0)
                html_parts.append(f"<h3>{self._inline_md_to_html(stripped[4:])}</h3>")
            elif stripped.startswith("#### "):
                _set_ul_depth(0)
                html_parts.append(f"<h4>{self._inline_md_to_html(stripped[5:])}</h4>")
            elif stripped.startswith("> "):
                _set_ul_depth(0)
                html_parts.append(f"<blockquote>{self._inline_md_to_html(stripped[2:])}</blockquote>")
            elif stripped.startswith("- "):
                leading_spaces = len(line) - len(line.lstrip(" "))
                target_depth = min(leading_spaces // 2 + 1, ul_depth + 1)
                _set_ul_depth(target_depth)
                if li_open_at_depth[-1]:
                    html_parts.append("</li>")
                html_parts.append(f"<li>{self._inline_md_to_html(stripped[2:])}")
                li_open_at_depth[-1] = True
            elif stripped.startswith("---"):
                _set_ul_depth(0)
                html_parts.append("<hr>")
            elif stripped:
                _set_ul_depth(0)
                html_parts.append(f"<p>{self._inline_md_to_html(stripped)}</p>")
            else:
                _set_ul_depth(0)
            i += 1

        _set_ul_depth(0)
        html_parts.append("</body></html>")
        return "\n".join(html_parts)

    def _dimension_display_name(self, dim_id: str) -> str:
        name_map = {
            "project_info": "项目信息",
            "buyer_info": "甲方信息",
            "qualification": "资格要求",
            "technical": "技术需求",
            "scoring": "评分细则",
            "disqualification": "废标红线",
            "deposit": "保证金",
            "opening": "开标要求",
            "evaluation": "评标办法",
            "commercial": "商务评分",
            "contract": "合同条款",
            "risk": "风险提示",
            "competition": "竞争态势",
            "timeline": "时间节点",
            "contacts": "关键联系人",
        }
        return name_map.get(dim_id, dim_id)

    def _key_display_name(self, key: str, context_key: str | None = None) -> str:
        return _key_display_name(key, context_key=context_key)
