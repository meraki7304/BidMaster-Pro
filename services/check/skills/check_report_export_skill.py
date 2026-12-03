"""检查报告导出 Skill（支持 Markdown / HTML / 真实 PyMuPDF PDF / JSON）。"""

from __future__ import annotations

import asyncio
import base64
import html as html_lib
import io
import json
import logging
import os
import tempfile
from datetime import datetime
from pathlib import Path
from typing import Any

from core.skill_engine.base import Skill, SkillContext, SkillResult

logger = logging.getLogger(__name__)

# 常见中文字体候选（Windows / Linux / macOS）
_CJK_FONT_CANDIDATES: tuple[str, ...] = (
    "C:/Windows/Fonts/simhei.ttf",
    "C:/Windows/Fonts/msyh.ttc",
    "C:/Windows/Fonts/simsun.ttc",
    "C:/Windows/Fonts/simfang.ttf",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
    "/System/Library/Fonts/PingFang.ttc",
)

_RISK_LABELS = {
    "high": "高风险",
    "critical": "极高风险",
    "medium": "中风险",
    "low": "低风险",
    "unrated": "未评级（未完成评估）",
    "unknown": "未评级（未完成评估）",
    "not_applicable": "不适用",
}

_EVAL_STATUS_LABELS = {
    "evaluated": "已评估",
    "unevaluated": "未评估",
    "not_applicable": "不适用",
}

_SOURCE_LABELS = {
    "upload": "外部上传定稿",
    "chapters": "站内生成章节",
}

_STATUS_LABELS = {
    "pass": "通过",
    "compliant": "符合",
    "consistent": "一致",
    "fail": "不通过",
    "non_compliant": "不符合",
    "inconsistent": "不一致",
    "warning": "警告",
    "pending": "待检查",
    "manual": "待人工确认",
    "unevaluated": "未评估",
    "unrated": "未评级",
    "not_applicable": "不适用",
}


def _find_cjk_font() -> tuple[str, str] | None:
    """优先复用 watermark 跨平台字体发现，返回首个可用的本地中文字体 (目录路径, 文件名)。"""
    try:
        from services.format.watermark import _discover_system_cjk_font_path

        discovered = _discover_system_cjk_font_path()
        if discovered and os.path.isfile(discovered):
            p = Path(discovered)
            return str(p.parent), p.name
    except Exception:
        pass

    for candidate in _CJK_FONT_CANDIDATES:
        if os.path.exists(candidate):
            p = Path(candidate)
            return str(p.parent), p.name
    return None


def _render_html_to_pdf_bytes(html_content: str) -> bytes:
    """使用 PyMuPDF Story 将 HTML 渲染为带中文字体与表格的真实 PDF 字节流。"""
    import pymupdf

    font_info = _find_cjk_font()
    tmp_font_dir: tempfile.TemporaryDirectory | None = None
    archive = None
    font_css = "body { font-family: sans-serif; font-size: 10pt; line-height: 1.5; color: #1f2937; }"
    if font_info:
        font_dir, font_file = font_info
        archive = pymupdf.Archive(font_dir)
        font_css = (
            f"@font-face {{ font-family: BidCJK; src: url({font_file}); }}\n"
            "body, table, th, td, h1, h2, h3, p, li { font-family: BidCJK, sans-serif; }\n"
            "body { font-size: 10pt; line-height: 1.5; color: #1f2937; }"
        )
    else:
        # 零系统 CJK 字体容器兜底：提取 PyMuPDF 内置 china-ss 字体写入临时目录供 Story 加载
        try:
            from services.format.watermark import _load_pymupdf_cjk_font_bytes

            font_bytes = _load_pymupdf_cjk_font_bytes()
            tmp_font_dir = tempfile.TemporaryDirectory(prefix="bid_cjk_font_")
            fallback_name = "china_ss.ttf"
            (Path(tmp_font_dir.name) / fallback_name).write_bytes(font_bytes)
            archive = pymupdf.Archive(tmp_font_dir.name)
            font_css = (
                f"@font-face {{ font-family: BidCJK; src: url({fallback_name}); }}\n"
                "body, table, th, td, h1, h2, h3, p, li { font-family: BidCJK, sans-serif; }\n"
                "body { font-size: 10pt; line-height: 1.5; color: #1f2937; }"
            )
        except Exception as exc:
            logger.warning("加载内置 PyMuPDF china-ss 兜底字体失败，回退默认字体: %s", exc)

    user_css = (
        font_css
        + "\n"
        + "h1 { font-size: 16pt; color: #1d4ed8; border-bottom: 1.5pt solid #1d4ed8; padding-bottom: 4pt; margin-bottom: 10pt; }\n"
        + "h2 { font-size: 12.5pt; color: #111827; margin-top: 14pt; margin-bottom: 6pt; }\n"
        + "h3 { font-size: 10.5pt; color: #374151; margin-top: 8pt; margin-bottom: 4pt; }\n"
        + "p, li { font-size: 9.5pt; margin: 3pt 0; }\n"
        + "table { width: 100%; border-collapse: collapse; margin: 8pt 0; font-size: 8.5pt; }\n"
        + "th, td { border: 0.6pt solid #cbd5e1; padding: 5pt 6pt; text-align: left; vertical-align: top; }\n"
        + "th { background-color: #f1f5f9; font-weight: bold; color: #0f172a; }\n"
        + ".badge-high { color: #dc2626; font-weight: bold; }\n"
        + ".badge-medium { color: #d97706; font-weight: bold; }\n"
        + ".badge-low { color: #059669; font-weight: bold; }\n"
        + ".meta { color: #4b5563; font-size: 9pt; }\n"
        + ".footer { color: #6b7280; font-size: 8pt; margin-top: 16pt; border-top: 0.5pt solid #e5e7eb; padding-top: 6pt; }\n"
    )

    try:
        story = pymupdf.Story(html=html_content, user_css=user_css, archive=archive)
        buf = io.BytesIO()
        writer = pymupdf.DocumentWriter(buf)
        mediabox = pymupdf.paper_rect("a4")
        where = mediabox + (36, 40, -36, -40)

        more = 1
        page_guard = 0
        while more and page_guard < 100:
            dev = writer.begin_page(mediabox)
            more, _ = story.place(where)
            story.draw(dev)
            writer.end_page()
            page_guard += 1
        writer.close()

        raw_bytes = buf.getvalue()
        # 子集化嵌入字体并压缩，大幅减小 PDF 体积（避免嵌入整颗 10MB 字体）
        doc = pymupdf.open(stream=raw_bytes, filetype="pdf")
        try:
            try:
                doc.subset_fonts()
            except Exception:
                pass
            return doc.tobytes(garbage=4, deflate=True)
        finally:
            doc.close()
    finally:
        if tmp_font_dir is not None:
            tmp_font_dir.cleanup()


class CheckReportExportSkill(Skill):
    name = "check_report_export"
    description = "检查报告导出(Markdown/PDF/HTML/JSON)"
    category = "check"
    version = "2.0.0"
    triggers = ["导出报告", "报告导出", "检查报告"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        report_data = ctx.parameters.get("report_data", {})
        format_type = str(ctx.parameters.get("format", "markdown") or "markdown").strip().lower()
        project_name = str(ctx.parameters.get("project_name", "未命名项目") or "未命名项目")

        if not isinstance(report_data, dict) or not report_data:
            return SkillResult(success=False, error="无报告数据")

        if format_type in ("md", "markdown"):
            content = self._to_markdown(report_data, project_name)
            return SkillResult(
                success=True,
                data={
                    "content": content,
                    "format": "markdown",
                    "media_type": "text/markdown; charset=utf-8",
                    "filename_ext": ".md",
                    "size": len(content.encode("utf-8")),
                    "generated_at": datetime.now().isoformat(),
                },
            )

        if format_type == "html":
            content = self._to_html(report_data, project_name)
            return SkillResult(
                success=True,
                data={
                    "content": content,
                    "format": "html",
                    "media_type": "text/html; charset=utf-8",
                    "filename_ext": ".html",
                    "size": len(content.encode("utf-8")),
                    "generated_at": datetime.now().isoformat(),
                },
            )

        if format_type == "json":
            content = json.dumps(report_data, ensure_ascii=False, indent=2)
            return SkillResult(
                success=True,
                data={
                    "content": content,
                    "format": "json",
                    "media_type": "application/json; charset=utf-8",
                    "filename_ext": ".json",
                    "size": len(content.encode("utf-8")),
                    "generated_at": datetime.now().isoformat(),
                },
            )

        if format_type == "pdf":
            return_bytes = bool(ctx.parameters.get("return_bytes", False))
            html_content = self._to_html(report_data, project_name, for_pdf=True)
            try:
                pdf_bytes = await asyncio.to_thread(_render_html_to_pdf_bytes, html_content)
            except Exception as exc:
                logger.exception("检查报告 PDF 导出失败: %s", exc)
                return SkillResult(success=False, error=f"PDF 报告生成失败: {exc}")
            result_data: dict[str, Any] = {
                "pdf_base64": base64.b64encode(pdf_bytes).decode("ascii"),
                "content": "",
                "format": "pdf",
                "media_type": "application/pdf",
                "filename_ext": ".pdf",
                "size": len(pdf_bytes),
                "generated_at": datetime.now().isoformat(),
            }
            if return_bytes:
                result_data["pdf_bytes"] = pdf_bytes
            return SkillResult(success=True, data=result_data)

        return SkillResult(success=False, error=f"不支持的导出格式: {format_type}（仅支持 markdown/html/pdf/json）")

    def _collect_table_rows(self, data: dict[str, Any]) -> list[dict[str, str]]:
        """从多种检查报告 schema 中提取统一表格行（checks / items / issues / categories / dimensions）。"""
        rows: list[dict[str, str]] = []

        checks = data.get("checks")
        if isinstance(checks, list) and checks:
            for item in checks:
                if not isinstance(item, dict):
                    continue
                rows.append({
                    "name": str(item.get("check_name") or item.get("check_type") or ""),
                    "required": str(item.get("required") or item.get("tender_requirement") or item.get("required_by_tender") or item.get("required_period") or ""),
                    "actual": str(item.get("actual") or item.get("bid_content") or item.get("found") or item.get("found_in_bid") or item.get("actual_period") or ""),
                    "status": str(item.get("status") or "unknown"),
                    "detail": str(item.get("detail") or item.get("suggestion") or ""),
                })
            return rows

        items = data.get("items")
        if isinstance(items, list) and items:
            for item in items:
                if not isinstance(item, dict):
                    continue
                rows.append({
                    "name": str(item.get("param_id") or item.get("clause_no") or item.get("requirement") or "")[:40],
                    "required": str(item.get("requirement") or item.get("clause") or ""),
                    "actual": str(item.get("response_content") or item.get("response") or ("已响应" if item.get("response_found") else "未找到响应")),
                    "status": str(item.get("status") or item.get("risk_level") or "unknown"),
                    "detail": str(item.get("detail") or item.get("suggestion") or ""),
                })
            return rows

        categories = data.get("categories")
        if isinstance(categories, list) and categories:
            for cat in categories:
                if not isinstance(cat, dict):
                    continue
                cat_name = str(cat.get("category") or "")
                for item in cat.get("items", []):
                    if not isinstance(item, dict):
                        continue
                    rows.append({
                        "name": f"{item.get('id', '')} ({cat_name})",
                        "required": str(item.get("content") or ""),
                        "actual": str(item.get("check_type") or item.get("check_skill") or ""),
                        "status": str(item.get("status") or "pending"),
                        "detail": str(item.get("evidence") or ""),
                    })
            return rows

        dimensions = data.get("dimensions")
        if isinstance(dimensions, dict) and dimensions:
            for dim_id, info in dimensions.items():
                if not isinstance(info, dict):
                    continue
                score_val = info.get("score")
                score_str = f"{score_val}" if score_val is not None else "未评估"
                rows.append({
                    "name": str(info.get("label") or dim_id),
                    "required": f"权重 {int(round(float(info.get('weight', 0)) * 100))}%",
                    "actual": f"风险分 {score_str}",
                    "status": str(info.get("risk_level") or info.get("status") or ""),
                    "detail": str(info.get("detail") or ""),
                })
            return rows

        issues = data.get("issues")
        if isinstance(issues, list) and issues:
            for item in issues:
                if not isinstance(item, dict):
                    continue
                rows.append({
                    "name": str(item.get("type") or "问题"),
                    "required": str(item.get("location") or ""),
                    "actual": str(item.get("original") or ""),
                    "status": str(item.get("severity") or "medium"),
                    "detail": str(item.get("description") or item.get("suggestion") or ""),
                })
            return rows

        return rows

    def _to_markdown(self, data: dict[str, Any], project_name: str) -> str:
        lines: list[str] = []
        lines.append("# 投标文件检查报告")
        lines.append("")
        lines.append(f"**项目名称**: {project_name}")
        lines.append(f"**生成时间**: {datetime.now().strftime('%Y-%m-%d %H:%M:%S')}")

        bid_source = data.get("bid_source")
        if isinstance(bid_source, dict) and bid_source:
            src_code = str(bid_source.get("source") or "")
            src_label = _SOURCE_LABELS.get(src_code, src_code or "未知")
            lines.append(f"**审查定稿来源**: {src_label} ({src_code})")
            if bid_source.get("filename"):
                lines.append(f"**定稿文件**: {bid_source.get('filename')}")
            if bid_source.get("document_id"):
                lines.append(f"**定稿文档ID**: `{bid_source.get('document_id')}`")
            if bid_source.get("version"):
                lines.append(f"**定稿版本**: `{bid_source.get('version')}`")
            if bid_source.get("content_sha256"):
                lines.append(f"**正文摘要(SHA-256)**: `{bid_source.get('content_sha256')}`")
        lines.append("")

        eval_status = str(data.get("evaluation_status") or "").strip().lower()
        risk_level = str(data.get("risk_level") or data.get("overall_risk") or "unrated").strip().lower()
        if eval_status == "unevaluated" and risk_level == "low":
            risk_level = "unrated"
        risk_emoji = {
            "high": "🔴",
            "critical": "🔴",
            "medium": "🟡",
            "low": "🟢",
            "unrated": "🟠",
            "unknown": "🟠",
            "not_applicable": "⚪",
        }.get(risk_level, "⚪")
        lines.append("## 检查概要")
        lines.append("")
        if eval_status:
            lines.append(f"- 评估状态: {_EVAL_STATUS_LABELS.get(eval_status, eval_status)}")
        lines.append(f"- 风险等级: {risk_emoji} {_RISK_LABELS.get(risk_level, risk_level)}")
        if "can_release" in data:
            lines.append(f"- 放行门禁: {'允许放行' if data.get('can_release') else '禁止放行'}")
        if "coverage_complete" in data:
            lines.append(f"- 必检项覆盖完整: {'是' if data.get('coverage_complete') else '否'}")
        if data.get("unevaluated_reason"):
            lines.append(f"- 未评估原因: {data.get('unevaluated_reason')}")
        if data.get("not_applicable_reason"):
            lines.append(f"- 不适用依据: {data.get('not_applicable_reason')}")
        if data.get("conclusion"):
            lines.append(f"- 综合结论: {data.get('conclusion')}")
        if "composite_score" in data and data.get("composite_score") is not None:
            lines.append(f"- 综合风险评分: {data.get('composite_score')} / 100")
        if data.get("veto"):
            lines.append(f"- 一票否决: 是（{'；'.join(data.get('veto_reasons') or [])}）")
        if "can_submit" in data:
            lines.append(f"- 提交就绪结论: {'可提交' if data.get('can_submit') else '存在阻断项，暂不建议提交'}")

        summary = data.get("summary")
        if isinstance(summary, dict) and summary:
            for k, v in summary.items():
                if k in ("total", "passed", "failed", "warning", "compliant", "non_compliant"):
                    lines.append(f"- {k}: {v}")
        lines.append("")

        rows = self._collect_table_rows(data)
        if rows:
            lines.append("## 详细检查结果")
            lines.append("")
            lines.append("| 检查项 | 要求/基准 | 实际情况 | 状态 | 说明 |")
            lines.append("|--------|-----------|----------|------|------|")
            for row in rows:
                st = row["status"]
                st_label = _STATUS_LABELS.get(st.lower(), st)
                lines.append(
                    f"| {row['name'][:40]} | {row['required'][:50]} | {row['actual'][:50]} | {st_label} | {row['detail'][:60]} |"
                )
            lines.append("")

            failed = [
                r for r in rows
                if r["status"].lower() in ("fail", "non_compliant", "inconsistent", "high", "critical")
            ]
            if failed:
                lines.append("## 不通过/高风险项详情")
                lines.append("")
                for i, row in enumerate(failed, 1):
                    lines.append(f"### {i}. {row['name']}")
                    lines.append("")
                    if row["required"]:
                        lines.append(f"- **招标要求**: {row['required']}")
                    if row["actual"]:
                        lines.append(f"- **实际情况**: {row['actual']}")
                    if row["detail"]:
                        lines.append(f"- **详细说明**: {row['detail']}")
                    lines.append("")
        else:
            for key, value in data.items():
                if key in ("checks", "summary", "risk_level", "has_critical_issues"):
                    continue
                lines.append(f"## {key}")
                lines.append("")
                if isinstance(value, (list, dict)):
                    lines.append("```json")
                    lines.append(json.dumps(value, ensure_ascii=False, indent=2)[:2000])
                    lines.append("```")
                else:
                    lines.append(f"{value}")
                lines.append("")

        recommendations = data.get("recommendations") or data.get("blocking_reasons")
        if isinstance(recommendations, list) and recommendations:
            lines.append("## 整改建议与阻断说明")
            lines.append("")
            for rec in recommendations:
                lines.append(f"- {rec}")
            lines.append("")

        lines.append("---")
        lines.append("*报告由 BidMaster Pro 自动生成*")
        return "\n".join(lines)

    def _to_html(
        self,
        data: dict[str, Any],
        project_name: str,
        *,
        for_pdf: bool = False,
    ) -> str:
        esc = html_lib.escape
        eval_status = str(data.get("evaluation_status") or "").strip().lower()
        risk_level = str(data.get("risk_level") or data.get("overall_risk") or "unrated").strip().lower()
        if eval_status == "unevaluated" and risk_level == "low":
            risk_level = "unrated"
        risk_cn = _RISK_LABELS.get(risk_level, risk_level)
        badge_cls = (
            "badge-high"
            if risk_level in ("high", "critical")
            else ("badge-medium" if risk_level in ("medium", "unrated", "unknown") else "badge-low")
        )
        now_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S")

        parts: list[str] = [
            "<!DOCTYPE html>",
            "<html lang='zh-CN'><head><meta charset='utf-8'>",
            f"<title>投标文件检查报告 - {esc(project_name)}</title>",
        ]
        if not for_pdf:
            parts.extend([
                "<style>",
                "body { font-family: 'Microsoft YaHei', 'PingFang SC', sans-serif; max-width: 960px; margin: 0 auto; padding: 24px; color: #1f2937; }",
                "h1 { color: #1d4ed8; border-bottom: 2px solid #1d4ed8; padding-bottom: 8px; }",
                "h2 { color: #111827; margin-top: 24px; }",
                "table { border-collapse: collapse; width: 100%; margin: 12px 0; font-size: 14px; }",
                "th, td { border: 1px solid #d1d5db; padding: 8px 10px; text-align: left; vertical-align: top; }",
                "th { background: #f3f4f6; font-weight: 600; }",
                ".badge-high { color: #dc2626; font-weight: 700; }",
                ".badge-medium { color: #d97706; font-weight: 700; }",
                ".badge-low { color: #059669; font-weight: 700; }",
                ".meta { color: #4b5563; font-size: 14px; }",
                ".footer { color: #6b7280; font-size: 12px; margin-top: 24px; border-top: 1px solid #e5e7eb; padding-top: 10px; }",
                "</style>",
            ])
        parts.append("</head><body>")
        parts.append("<h1>投标文件检查报告</h1>")
        parts.append(f"<p class='meta'><strong>项目名称：</strong>{esc(project_name)} &nbsp;|&nbsp; <strong>生成时间：</strong>{esc(now_str)}</p>")

        bid_source = data.get("bid_source")
        if isinstance(bid_source, dict) and bid_source:
            src_code = str(bid_source.get("source") or "")
            src_label = _SOURCE_LABELS.get(src_code, src_code or "未知")
            src_bits = [f"<strong>审查定稿来源：</strong>{esc(src_label)} ({esc(src_code)})"]
            if bid_source.get("filename"):
                src_bits.append(f"<strong>文件：</strong>{esc(str(bid_source.get('filename')))}")
            if bid_source.get("document_id"):
                src_bits.append(f"<strong>文档ID：</strong>{esc(str(bid_source.get('document_id')))}")
            if bid_source.get("version"):
                src_bits.append(f"<strong>版本：</strong>{esc(str(bid_source.get('version')))}")
            if bid_source.get("content_sha256"):
                src_bits.append(f"<strong>摘要(SHA-256)：</strong>{esc(str(bid_source.get('content_sha256')))}")
            parts.append(f"<p class='meta'>{' &nbsp;|&nbsp; '.join(src_bits)}</p>")

        parts.append("<h2>检查概要</h2><ul>")
        if eval_status:
            parts.append(f"<li><strong>评估状态：</strong>{esc(_EVAL_STATUS_LABELS.get(eval_status, eval_status))}</li>")
        parts.append(f"<li><strong>综合风险等级：</strong><span class='{badge_cls}'>{esc(risk_cn)}</span></li>")
        if "can_release" in data:
            rel_txt = "允许放行" if data.get("can_release") else "禁止放行"
            rel_cls = "badge-low" if data.get("can_release") else "badge-high"
            parts.append(f"<li><strong>放行门禁：</strong><span class='{rel_cls}'>{rel_txt}</span></li>")
        if data.get("unevaluated_reason"):
            parts.append(f"<li><strong>未评估原因：</strong>{esc(str(data.get('unevaluated_reason')))}</li>")
        if data.get("not_applicable_reason"):
            parts.append(f"<li><strong>不适用依据：</strong>{esc(str(data.get('not_applicable_reason')))}</li>")
        if data.get("conclusion"):
            parts.append(f"<li><strong>综合结论：</strong>{esc(str(data.get('conclusion')))}</li>")
        if "composite_score" in data and data.get("composite_score") is not None:
            parts.append(f"<li><strong>综合风险评分：</strong>{esc(str(data.get('composite_score')))} / 100</li>")
        if data.get("veto"):
            reasons = "；".join(str(r) for r in (data.get("veto_reasons") or []))
            parts.append(f"<li><strong>一票否决触发：</strong><span class='badge-high'>{esc(reasons or '触发废标红线')}</span></li>")
        if "can_submit" in data:
            verdict = "可提交" if data.get("can_submit") else "存在阻断项，暂不建议提交"
            cls = "badge-low" if data.get("can_submit") else "badge-high"
            parts.append(f"<li><strong>提交就绪结论：</strong><span class='{cls}'>{verdict}</span></li>")
        summary = data.get("summary")
        if isinstance(summary, dict):
            stat_items = [
                f"{k}: {v}"
                for k, v in summary.items()
                if k in ("total", "passed", "failed", "warning", "compliant", "non_compliant")
            ]
            if stat_items:
                parts.append(f"<li><strong>统计摘要：</strong>{esc(' / '.join(stat_items))}</li>")
        parts.append("</ul>")

        rows = self._collect_table_rows(data)
        if rows:
            parts.append("<h2>详细检查结果</h2>")
            parts.append("<table><thead><tr>")
            parts.append("<th>检查项</th><th>招标要求/基准</th><th>实际情况</th><th>状态</th><th>说明</th>")
            parts.append("</tr></thead><tbody>")
            for row in rows:
                st = row["status"]
                st_low = st.lower()
                st_cn = _STATUS_LABELS.get(st_low, st)
                st_cls = (
                    "badge-high"
                    if st_low in ("fail", "non_compliant", "inconsistent", "high", "critical")
                    else ("badge-medium" if st_low in ("warning", "medium", "pending", "manual") else "badge-low")
                )
                parts.append(
                    "<tr>"
                    f"<td>{esc(row['name'])}</td>"
                    f"<td>{esc(row['required'])}</td>"
                    f"<td>{esc(row['actual'])}</td>"
                    f"<td class='{st_cls}'>{esc(st_cn)}</td>"
                    f"<td>{esc(row['detail'])}</td>"
                    "</tr>"
                )
            parts.append("</tbody></table>")
        else:
            parts.append("<h2>原始检查详情</h2>")
            parts.append(f"<pre>{esc(json.dumps(data, ensure_ascii=False, indent=2)[:4000])}</pre>")

        recommendations = data.get("recommendations") or data.get("blocking_reasons")
        if isinstance(recommendations, list) and recommendations:
            parts.append("<h2>整改建议与阻断说明</h2><ul>")
            for rec in recommendations:
                parts.append(f"<li>{esc(str(rec))}</li>")
            parts.append("</ul>")

        parts.append("<p class='footer'>报告由 BidMaster Pro 智能标书审查引擎自动生成</p>")
        parts.append("</body></html>")
        return "\n".join(parts)
