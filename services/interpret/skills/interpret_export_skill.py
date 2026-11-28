from __future__ import annotations

import html
import json
import re
from datetime import datetime
from typing import Any

from core.skill_engine.base import Skill, SkillContext, SkillResult


def _md_cell(value: Any) -> str:
    """安全转义 Markdown 表格单元格内容。"""
    if value is None:
        return ""
    if isinstance(value, bool):
        return "是" if value else "否"
    text = str(value).replace("\r\n", " ").replace("\n", " ").replace("|", "\\|").strip()
    return text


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
    version = "2.0.0"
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
                        level_label.get(item.get("level", "normal"), item.get("marker", "")),
                        item.get("clause_no", ""),
                        item.get("module", ""),
                        item.get("requirement", ""),
                        item.get("evidence_required", ""),
                    ]
                    for item in mt
                    if isinstance(item, dict)
                ]
                lines.extend(_build_md_table(["编号", "级别", "条款号", "模块/设备", "具体技术与服务指标要求", "所需证明材料"], rows))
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
                    ]
                    for item in qr
                    if isinstance(item, dict)
                ]
                lines.extend(_build_md_table(["编号", "条款号", "类别", "是否废标", "具体要求", "佐证材料", "不满足后果"], rows))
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
                    ]
                    for item in sp
                    if isinstance(item, dict)
                ]
                lines.extend(_build_md_table(["编号", "条款号", "类别", "评分项", "分值", "满分评判细则", "得分抓手/佐证", "建议应答章节"], rows))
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
                    ]
                    for item in cc
                    if isinstance(item, dict)
                ]
                lines.extend(_build_md_table(["编号", "条款号", "主题", "核心数值/结论", "具体规则说明", "红线属性"], rows))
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
                    ]
                    for item in sf
                    if isinstance(item, dict)
                ]
                lines.extend(_build_md_table(["编号", "条款号", "主题", "硬性要求", "时间节点/地点"], rows))
                lines.append("")

            # 1.6 排他倾向风险与质疑澄清要点
            rc = key_points.get("risk_clarification") or []
            if rc:
                lines.append("### 1.6 排他倾向风险与质疑澄清要点")
                lines.append("")
                sev_map = {"critical": "致命", "high": "高", "medium": "中", "low": "低"}
                rows = [
                    [
                        item.get("id", ""),
                        item.get("clause_no", ""),
                        item.get("category", ""),
                        sev_map.get(item.get("severity", "medium"), item.get("severity", "")),
                        item.get("clause_content", ""),
                        item.get("analysis", ""),
                        item.get("action_suggestion", ""),
                    ]
                    for item in rc
                    if isinstance(item, dict)
                ]
                lines.extend(_build_md_table(["编号", "条款号", "风险类别", "严重程度", "问题条款原文", "倾向性分析", "应对/质疑澄清要点"], rows))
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
                ]
                for idx, r in enumerate(matrix_rows, 1)
                if isinstance(r, dict)
            ]
            lines.extend(_build_md_table(["序号", "类别", "评分项", "分值", "评分标准", "得分抓手/佐证", "建议应答章节"], rows))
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
                lines.append(f"- **综合风险等级**: {overall}（共 {len(risk_list)} 项风险条款）")
            recs = risk_flags.get("actionable_recommendations") if isinstance(risk_flags, dict) else None
            if isinstance(recs, list) and recs:
                lines.append("- **核心应对建议**:")
                for rec in recs:
                    lines.append(f"  - {rec}")
            lines.append("")
            for risk in risk_list:
                if not isinstance(risk, dict):
                    continue
                severity = risk.get("severity", "medium")
                severity_icon = {"critical": "🔴", "high": "🟠", "medium": "🟡", "low": "🟢"}.get(severity, "⚪")
                lines.append(f"### {severity_icon} {risk.get('title', '风险项')}")
                lines.append("")
                if risk.get("category"):
                    lines.append(f"- **类别**: {risk.get('category')}")
                if risk.get("location"):
                    lines.append(f"- **位置**: {risk.get('location')}")
                if risk.get("content"):
                    lines.append(f"- **原文**: {risk.get('content')}")
                if risk.get("analysis"):
                    lines.append(f"- **分析**: {risk.get('analysis')}")
                if risk.get("legal_basis"):
                    lines.append(f"- **依据**: {risk.get('legal_basis')}")
                if risk.get("suggestion"):
                    lines.append(f"- **应对建议**: {risk.get('suggestion')}")
                if risk.get("negotiation_points"):
                    lines.append(f"- **质疑/澄清要点**: {risk.get('negotiation_points')}")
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
                        if str(key).startswith("_") or value is None or value == "" or value == [] or value == {}:
                            continue
                        has_any = True
                        display_key = self._key_display_name(key)
                        if isinstance(value, list):
                            lines.append(f"- **{display_key}**:")
                            for i, item in enumerate(value, 1):
                                if isinstance(item, dict):
                                    item_str = " | ".join(
                                        f"{self._key_display_name(k)}: {v}" for k, v in item.items() if v is not None
                                    )
                                    lines.append(f"  - {i}. {item_str}")
                                else:
                                    lines.append(f"  - {item}")
                        elif isinstance(value, dict):
                            lines.append(f"- **{display_key}**:")
                            for k, v in value.items():
                                if v is not None:
                                    lines.append(f"  - {self._key_display_name(k)}: {v}")
                        else:
                            lines.append(f"- **{display_key}**: {value}")
                    if not has_any:
                        lines.append("- （未提及）")
                    lines.append("")
                elif isinstance(dim_data, list):
                    for item in dim_data:
                        if isinstance(item, dict):
                            lines.append("- " + " | ".join(
                                f"{k}: {v}" for k, v in item.items() if v is not None
                            ))
                        else:
                            lines.append(f"- {item}")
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
            "table { border-collapse: collapse; width: 100%; margin: 12px 0; font-size: 13px; }",
            "th, td { border: 1px solid #d1d5db; padding: 8px 10px; text-align: left; vertical-align: top; word-break: break-word; }",
            "th { background: #eff6ff; color: #1e3a8a; font-weight: 600; }",
            "tr:nth-child(even) td { background: #fafafa; }",
            "blockquote { border-left: 4px solid #f59e0b; background: #fffbeb; padding: 8px 16px; margin: 8px 0; color: #92400e; }",
            "ul { margin: 6px 0 12px 0; padding-left: 22px; }",
            "li { margin: 3px 0; }",
            "hr { border: none; border-top: 1px solid #e5e7eb; margin: 24px 0; }",
            "</style></head><body>",
        ]

        raw_lines = md_content.split("\n")
        i = 0
        n = len(raw_lines)
        in_ul = False

        def _close_ul() -> None:
            nonlocal in_ul
            if in_ul:
                html_parts.append("</ul>")
                in_ul = False

        while i < n:
            line = raw_lines[i]
            stripped = line.strip()

            # Markdown 表格解析
            if stripped.startswith("|") and stripped.endswith("|") and i + 1 < n:
                next_s = raw_lines[i + 1].strip()
                if next_s.startswith("|") and re.match(r"^\|[\s:\-|]+\|$", next_s):
                    _close_ul()
                    headers = [c.strip().replace("\\|", "|") for c in stripped.strip("|").split("|")]
                    html_parts.append("<table><thead><tr>" + "".join(
                        f"<th>{self._inline_md_to_html(h)}</th>" for h in headers
                    ) + "</tr></thead><tbody>")
                    i += 2
                    while i < n:
                        row_s = raw_lines[i].strip()
                        if not (row_s.startswith("|") and row_s.endswith("|")):
                            break
                        cells = [c.strip().replace("\\|", "|") for c in row_s.strip("|").split("|")]
                        html_parts.append("<tr>" + "".join(
                            f"<td>{self._inline_md_to_html(c)}</td>" for c in cells
                        ) + "</tr>")
                        i += 1
                    html_parts.append("</tbody></table>")
                    continue

            if stripped.startswith("# "):
                _close_ul()
                html_parts.append(f"<h1>{self._inline_md_to_html(stripped[2:])}</h1>")
            elif stripped.startswith("## "):
                _close_ul()
                html_parts.append(f"<h2>{self._inline_md_to_html(stripped[3:])}</h2>")
            elif stripped.startswith("### "):
                _close_ul()
                html_parts.append(f"<h3>{self._inline_md_to_html(stripped[4:])}</h3>")
            elif stripped.startswith("> "):
                _close_ul()
                html_parts.append(f"<blockquote>{self._inline_md_to_html(stripped[2:])}</blockquote>")
            elif stripped.startswith("- "):
                if not in_ul:
                    html_parts.append("<ul>")
                    in_ul = True
                html_parts.append(f"<li>{self._inline_md_to_html(stripped[2:])}</li>")
            elif stripped.startswith("---"):
                _close_ul()
                html_parts.append("<hr>")
            elif stripped:
                _close_ul()
                html_parts.append(f"<p>{self._inline_md_to_html(stripped)}</p>")
            else:
                _close_ul()
            i += 1

        _close_ul()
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

    def _key_display_name(self, key: str) -> str:
        cn_labels = {
            "project_name": "项目名称",
            "project_code": "项目编号",
            "procurement_method": "采购方式",
            "budget_amount": "预算金额",
            "procurement_unit": "采购单位",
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
            "technical_parameters": "主要技术参数",
            "technical_standards": "技术标准/规范",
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
            "opening_time": "开标时间",
            "opening_location": "开标地点",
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
            "breach_liability": "违约责任",
            "warranty_period": "质保期",
            "acceptance_standard": "验收标准",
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
        }
        if key in cn_labels:
            return cn_labels[key]
        if "_" in key:
            parts = key.split("_")
            return "".join(p.capitalize() for p in parts)
        return key
