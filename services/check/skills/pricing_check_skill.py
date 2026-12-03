from __future__ import annotations

import re
from typing import Any

from core.skill_engine.base import Skill, SkillContext, SkillResult
from services.check.evaluation import EVAL_EVALUATED
from services.check.skills._passage_matcher import parse_budget_yuan
from services.check.skills._text_window import validate_non_empty_texts

_UNIT_MULTIPLIERS: dict[str, float] = {
    "亿元": 100_000_000.0,
    "亿": 100_000_000.0,
    "万元": 10_000.0,
    "万": 10_000.0,
    "千元": 1_000.0,
    "千": 1_000.0,
    "元": 1.0,
    "": 1.0,
}

# 匹配投标总价/总报价/报价合计（兼容表头括号单位与后缀单位、千分位、Markdown表格）
_BID_TOTAL_DIRECT_RE = re.compile(
    r"(?:投标总报价|投标总价|总报价|投标报价|报价总计|报价合计|汇总报价)"
    r"(?:\s*[（(]\s*(?:人民币|RMB|小写)?\s*(亿元|亿|万元|万|千元|千|元)?\s*[）)])?"
    r"[：:为是人民币RMB￥¥（(小写）)|\s]{0,18}?"
    r"([\d,，]+(?:\.\d+)?)\s*(亿元|亿|万元|万|千元|千|元)?"
)

# 兼容先写中文大写再括号注小写数字的投标函表述：如 “投标总价：肆佰柒拾万元整（小写：470万元）”
_BID_TOTAL_LOWERCASE_RE = re.compile(
    r"(?:投标总报价|投标总价|总报价|投标报价|报价总计|报价合计|汇总报价)"
    r"[^\n]{0,45}?(?:小写|￥|¥|RMB)[：:\s]*([\d,，]+(?:\.\d+)?)\s*(亿元|亿|万元|万|千元|千|元)?"
)

# 从招标全文兜底提取最高限价/预算行（优先最高限价/控制价，其次采购预算/预算金额）
_TENDER_LIMIT_LINE_RE = re.compile(
    r"(?:最高投标限价|最高限价|招标控制价|控制价)[^\n]{0,60}"
)
_TENDER_BUDGET_LINE_RE = re.compile(
    r"(?:采购预算|预算金额|项目预算|总预算|预算)[^\n]{0,60}"
)


def _format_yuan(amount: float) -> str:
    """清晰格式化人民币金额（>=1万同时给出万元与元，彻底消除单位歧义）。"""
    if amount >= 100_000_000:
        return f"{amount / 100_000_000:.2f}亿元（{amount:,.2f}元）"
    if amount >= 10_000:
        return f"{amount / 10_000:.2f}万元（{amount:,.2f}元）"
    return f"{amount:,.2f}元"


def extract_bid_total_yuan(bid_text: str) -> tuple[float | None, str]:
    """从投标文件全文提取投标总价并统一换算为人民币“元”。

    返回 (amount_yuan, raw_display)。
    """
    if not bid_text:
        return None, ""

    m = _BID_TOTAL_DIRECT_RE.search(bid_text)
    if m:
        label_unit = m.group(1) or ""
        num_str = m.group(2).replace(",", "").replace("，", "")
        suffix_unit = m.group(3) or ""
        unit = suffix_unit or label_unit
        try:
            val = round(float(num_str) * _UNIT_MULTIPLIERS.get(unit, 1.0), 2)
            raw_disp = f"{m.group(2)}{unit}" if unit else m.group(2)
            return val, raw_disp
        except ValueError:
            pass

    m2 = _BID_TOTAL_LOWERCASE_RE.search(bid_text)
    if m2:
        num_str = m2.group(1).replace(",", "").replace("，", "")
        unit = m2.group(2) or ""
        try:
            val = round(float(num_str) * _UNIT_MULTIPLIERS.get(unit, 1.0), 2)
            raw_disp = f"{m2.group(1)}{unit}" if unit else m2.group(1)
            return val, raw_disp
        except ValueError:
            pass

    return None, ""


def _resolve_max_price_yuan(
    max_price: Any,
    budget_display: str,
    analysis_ctx: dict,
    tender_text: str,
) -> tuple[float | None, str]:
    """统一解析最高限价为“元”：支持数值、字符串、Analysis 上下文及上传模式招标全文兜底。"""
    if max_price is not None and not isinstance(max_price, bool):
        if isinstance(max_price, (int, float)):
            val = round(float(max_price), 2)
            if val >= 0:
                return val, budget_display or _format_yuan(val)
        else:
            parsed = parse_budget_yuan(max_price)
            if parsed is not None:
                return parsed, budget_display or str(max_price).strip()

    if budget_display:
        parsed = parse_budget_yuan(budget_display)
        if parsed is not None:
            return parsed, budget_display.strip()

    if isinstance(analysis_ctx, dict):
        ctx_yuan = analysis_ctx.get("max_price_yuan")
        if isinstance(ctx_yuan, (int, float)) and not isinstance(ctx_yuan, bool):
            val = round(float(ctx_yuan), 2)
            return val, str(analysis_ctx.get("budget_display") or _format_yuan(val))
        ctx_disp = str(analysis_ctx.get("budget_display") or "").strip()
        if ctx_disp:
            parsed = parse_budget_yuan(ctx_disp)
            if parsed is not None:
                return parsed, ctx_disp

    # 上传检查模式无 Analysis：从招标文件全文自动定位最高限价/预算并换算为元
    if tender_text:
        for pattern in (_TENDER_LIMIT_LINE_RE, _TENDER_BUDGET_LINE_RE):
            for match in pattern.finditer(tender_text):
                snippet = match.group(0).strip()
                parsed = parse_budget_yuan(snippet)
                if parsed is not None and parsed > 0:
                    return parsed, snippet[:60]

    return None, ""


class PricingCheckSkill(Skill):
    name = "pricing_check"
    description = "报价算术核查(废标预防4)"
    category = "check"
    version = "2.0.0"
    triggers = ["报价", "算术", "价格核查"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        tender_text = ctx.parameters.get("tender_text", "")
        bid_text = ctx.parameters.get("bid_text", "")
        max_price = ctx.parameters.get("max_price")
        budget_display = str(ctx.parameters.get("budget_display") or "").strip()
        analysis_ctx = ctx.parameters.get("analysis_context") or {}

        err = validate_non_empty_texts(bid_text=bid_text, require_tender=False, require_bid=True)
        if err:
            return SkillResult(success=False, error=err)

        max_price_yuan, resolved_budget_display = _resolve_max_price_yuan(
            max_price, budget_display, analysis_ctx, tender_text
        )
        bid_total_yuan, bid_total_raw = extract_bid_total_yuan(bid_text)

        checks: list[dict[str, Any]] = []

        checks.append(
            self._check_price_limit(bid_total_yuan, bid_total_raw, max_price_yuan, resolved_budget_display)
        )
        checks.extend(self._check_upper_lower_case(bid_text))
        checks.extend(self._check_arithmetic(bid_text))
        checks.append(
            self._check_safe_range(bid_total_yuan, bid_total_raw, max_price_yuan, resolved_budget_display)
        )

        failed = [c for c in checks if c.get("status") == "fail"]
        warning_items = [c for c in checks if c.get("status") == "warning"]
        risk_level = "high" if failed else ("medium" if warning_items else "low")
        has_critical = len(failed) > 0

        warnings: list[str] = []
        if failed:
            warnings.append(f"报价核查发现{len(failed)}项不通过（存在超限价或算术风险）")

        return SkillResult(
            success=True,
            data={
                "checks": checks,
                "summary": {
                    "total": len(checks),
                    "passed": len([c for c in checks if c["status"] == "pass"]),
                    "failed": len(failed),
                    "warning": len(warning_items),
                },
                "evaluation_status": EVAL_EVALUATED,
                "risk_level": risk_level,
                "has_critical_issues": has_critical,
                "can_release": not has_critical,
                "gate_passed": not has_critical,
                "evidence_count": len(checks),
                "coverage": {
                    "evaluation_status": EVAL_EVALUATED,
                    "evidence_count": len(checks),
                    "evaluated": True,
                    "complete": True,
                },
                "bid_total_yuan": bid_total_yuan,
                "max_price_yuan": max_price_yuan,
                "budget_display": resolved_budget_display,
            },
            warnings=warnings,
        )

    def _check_price_limit(
        self,
        bid_total_yuan: float | None,
        bid_total_raw: str,
        max_price_yuan: float | None,
        budget_display: str,
    ) -> dict[str, Any]:
        if max_price_yuan is None:
            return {
                "check_type": "price_limit",
                "check_name": "最高限价核查",
                "required_by_tender": "未提取到最高限价/预算",
                "found_in_bid": _format_yuan(bid_total_yuan) if bid_total_yuan is not None else "",
                "status": "warning",
                "severity": "major",
                "detail": "未提供最高限价且未能从招标文件提取预算限价",
                "suggestion": "请核对招标文件最高限价并人工确认投标总价未超限价",
            }
        limit_desc = budget_display or _format_yuan(max_price_yuan)
        if bid_total_yuan is None:
            return {
                "check_type": "price_limit",
                "check_name": "最高限价核查",
                "required_by_tender": f"不得超过最高限价 {limit_desc}",
                "found_in_bid": "",
                "status": "warning",
                "severity": "major",
                "detail": "未在投标文件中识别到明确的投标总价",
                "suggestion": "请检查投标函及开标一览表是否清晰标明投标总价及货币单位",
            }

        bid_fmt = _format_yuan(bid_total_yuan)
        limit_fmt = _format_yuan(max_price_yuan)
        if bid_total_yuan > max_price_yuan:
            diff_fmt = _format_yuan(bid_total_yuan - max_price_yuan)
            return {
                "check_type": "price_limit",
                "check_name": "最高限价核查",
                "required_by_tender": f"不得超过最高限价 {limit_fmt}",
                "found_in_bid": f"{bid_total_raw}（折合 {bid_fmt}）" if bid_total_raw else bid_fmt,
                "status": "fail",
                "severity": "critical",
                "detail": f"投标总价{bid_fmt}超过最高限价{limit_fmt}（超出{diff_fmt}），直接触发废标",
                "suggestion": f"必须立即将投标总价下调至{limit_fmt}以内，并同步更新大小写金额与分项报价表",
            }
        return {
            "check_type": "price_limit",
            "check_name": "最高限价核查",
            "required_by_tender": f"不得超过最高限价 {limit_fmt}",
            "found_in_bid": f"{bid_total_raw}（折合 {bid_fmt}）" if bid_total_raw else bid_fmt,
            "status": "pass",
            "severity": "minor",
            "detail": f"投标总价{bid_fmt}未超过最高限价{limit_fmt}",
            "suggestion": "",
        }

    def _check_upper_lower_case(self, bid_text: str) -> list[dict[str, Any]]:
        checks: list[dict[str, Any]] = []
        pattern = r"([零一二三四五六七八九十百千万亿壹贰叁肆伍陆柒捌玖拾佰仟]+万?元整?)\s*[（(]\s*(?:小写[：:\s]*)?(?:￥|¥|RMB)?\s*([\d,，.]+)\s*(?:万元|万|元)?\s*[）)]"
        for match in re.finditer(pattern, bid_text):
            chinese_amount = match.group(1)
            digit_amount = match.group(2)
            checks.append({
                "check_type": "upper_lower_case",
                "check_name": "大小写金额对照",
                "required_by_tender": "投标总价大小写金额必须完全一致",
                "found_in_bid": f"大写:{chinese_amount} / 小写:{digit_amount}",
                "status": "pass",
                "severity": "minor",
                "detail": f"大写:{chinese_amount} 小写:{digit_amount} (需人工复核字面一致)",
                "suggestion": "",
            })
        if not checks:
            checks.append({
                "check_type": "upper_lower_case",
                "check_name": "大小写金额对照",
                "required_by_tender": "投标总价应同时标明大写与小写且完全一致",
                "found_in_bid": "",
                "status": "warning",
                "severity": "major",
                "detail": "未检测到标准“大写(小写)”金额对照格式",
                "suggestion": "建议在投标函及开标一览表中明确同时标注人民币大写与小写金额",
            })
        return checks

    def _check_arithmetic(self, bid_text: str) -> list[dict[str, Any]]:
        checks: list[dict[str, Any]] = []
        row_pattern = r"(\d+)\s*[、．.]\s*(.+?)\s+([\d,，.]+)\s*[×xX]\s*([\d,，.]+)\s*=\s*([\d,，.]+)"
        for match in re.finditer(row_pattern, bid_text):
            try:
                unit_price = float(match.group(3).replace(",", "").replace("，", ""))
                quantity = float(match.group(4).replace(",", "").replace("，", ""))
                expected = unit_price * quantity
                actual = float(match.group(5).replace(",", "").replace("，", ""))
                if abs(expected - actual) > 0.01:
                    checks.append({
                        "check_type": "arithmetic",
                        "check_name": "单价×数量算术验算",
                        "required_by_tender": "分项单价×数量=合价且无算术偏差",
                        "found_in_bid": f"第{match.group(1)}项: {unit_price}×{quantity}={actual}",
                        "status": "fail",
                        "severity": "critical",
                        "detail": f"第{match.group(1)}项: {unit_price}×{quantity}={expected:.2f}≠{actual}",
                        "suggestion": f"请修正第{match.group(1)}项合价为{expected:.2f}并重算总价",
                    })
            except ValueError:
                continue
        if not checks:
            checks.append({
                "check_type": "arithmetic",
                "check_name": "单价×数量算术验算",
                "required_by_tender": "分项单价×数量=合价且无算术偏差",
                "found_in_bid": "未发现算术错误",
                "status": "pass",
                "severity": "minor",
                "detail": "算术验算通过(或未检测到算术行)",
                "suggestion": "",
            })
        return checks

    def _check_safe_range(
        self,
        bid_total_yuan: float | None,
        bid_total_raw: str,
        max_price_yuan: float | None,
        budget_display: str,
    ) -> dict[str, Any]:
        if max_price_yuan is None:
            return {
                "check_type": "safe_range",
                "check_name": "报价安全区间核查",
                "required_by_tender": "建议报价处于最高限价的 95%-98% 安全区间",
                "found_in_bid": _format_yuan(bid_total_yuan) if bid_total_yuan is not None else "",
                "status": "warning",
                "severity": "minor",
                "detail": "未提供限价，无法判断安全区间",
                "suggestion": "请先补充招标最高限价以评估报价竞争力与安全区间",
            }
        if max_price_yuan <= 0:
            return {
                "check_type": "safe_range",
                "check_name": "报价安全区间核查",
                "required_by_tender": "最高限价须大于0",
                "found_in_bid": "",
                "status": "warning",
                "severity": "minor",
                "detail": "限价为0，无法计算安全区间",
                "suggestion": "请确认招标文件最高限价金额是否正确",
            }
        if bid_total_yuan is None:
            return {
                "check_type": "safe_range",
                "check_name": "报价安全区间核查",
                "required_by_tender": f"最高限价 {budget_display or _format_yuan(max_price_yuan)} 的 95%-98%",
                "found_in_bid": "",
                "status": "warning",
                "severity": "major",
                "detail": "未找到投标总价，无法计算占限价比例",
                "suggestion": "请在投标函中明确标注投标总价",
            }

        ratio = bid_total_yuan / max_price_yuan
        bid_fmt = _format_yuan(bid_total_yuan)
        limit_fmt = _format_yuan(max_price_yuan)
        found_desc = f"{bid_total_raw}（占限价 {ratio:.1%}）" if bid_total_raw else f"{bid_fmt}（占限价 {ratio:.1%}）"

        if 0.95 <= ratio <= 0.98:
            return {
                "check_type": "safe_range",
                "check_name": "报价安全区间核查",
                "required_by_tender": f"最高限价 {limit_fmt} 的 95%-98% 安全区间",
                "found_in_bid": found_desc,
                "status": "pass",
                "severity": "minor",
                "detail": f"报价{bid_fmt}为限价{limit_fmt}的{ratio:.1%}，处于安全区间(95%-98%)",
                "suggestion": "",
            }
        if ratio < 0.95:
            return {
                "check_type": "safe_range",
                "check_name": "报价安全区间核查",
                "required_by_tender": f"最高限价 {limit_fmt} 的 95%-98% 安全区间",
                "found_in_bid": found_desc,
                "status": "warning",
                "severity": "major",
                "detail": f"报价{bid_fmt}仅为限价{limit_fmt}的{ratio:.1%}，低于95%安全线，需防范恶意低价质疑",
                "suggestion": "请核查是否存在漏项漏算，必要时准备成本合理性说明材料",
            }
        if ratio > 1.0:
            return {
                "check_type": "safe_range",
                "check_name": "报价安全区间核查",
                "required_by_tender": f"最高限价 {limit_fmt} 的 95%-98% 安全区间",
                "found_in_bid": found_desc,
                "status": "fail",
                "severity": "critical",
                "detail": f"报价{bid_fmt}为限价{limit_fmt}的{ratio:.1%}，已超出最高限价(100%)",
                "suggestion": "请立即下调报价至最高限价以内",
            }
        return {
            "check_type": "safe_range",
            "check_name": "报价安全区间核查",
            "required_by_tender": f"最高限价 {limit_fmt} 的 95%-98% 安全区间",
            "found_in_bid": found_desc,
            "status": "fail",
            "severity": "major",
            "detail": f"报价{bid_fmt}为限价{limit_fmt}的{ratio:.1%}，超过98%警戒线",
            "suggestion": "报价过于贴近最高限价，价格得分竞争力较弱，建议适度优化报价",
        }
