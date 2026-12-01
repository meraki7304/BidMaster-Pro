"""管理中心共享成本折算工具（基于 `ModelPrice`，SQLite / PostgreSQL 双兼容）。

约定：
- 不内置任何默认单价；仅在 `model_prices` 对应字段非 NULL 时计入费用；
- 输入/输出 Token 按「元 / 百万 Token」折算，生图按「元 / 张」折算；
- 某维度下所有调用均未配置单价时，`cost` 返回 `None`；存在已配置单价的调用时返回保留 4 位小数的元数值，同时返回 `unpriced_tokens` 供前端提示。
"""
from __future__ import annotations

from typing import Any

from sqlalchemy import and_, case, func, or_

from services.models import ModelPrice, UsageLog


def price_join_cond():
    """UsageLog 与 ModelPrice 的外连接条件。"""
    return and_(
        UsageLog.provider_id == ModelPrice.provider_id,
        UsageLog.model == ModelPrice.model,
    )


def row_is_priced_expr():
    """判断单条 UsageLog 是否命中有效参考单价（全字段为 NULL 时视为未定价）。"""
    return or_(
        and_(UsageLog.capability == "image", ModelPrice.image_price.is_not(None)),
        and_(
            UsageLog.capability == "embedding",
            ModelPrice.input_price_per_mtok.is_not(None),
        ),
        and_(
            UsageLog.capability != "image",
            UsageLog.capability != "embedding",
            or_(
                ModelPrice.input_price_per_mtok.is_not(None),
                ModelPrice.output_price_per_mtok.is_not(None),
            ),
        ),
    )


def row_cost_expr():
    """单条 UsageLog 的 SQL 参考费用表达式（元）；未配置单价返回 NULL。"""
    eff_prompt = case(
        (
            (UsageLog.capability == "embedding") & (UsageLog.prompt_tokens == 0),
            UsageLog.total_tokens,
        ),
        else_=UsageLog.prompt_tokens,
    )
    token_cost = (
        func.coalesce(eff_prompt * ModelPrice.input_price_per_mtok / 1_000_000.0, 0.0)
        + func.coalesce(
            UsageLog.completion_tokens * ModelPrice.output_price_per_mtok / 1_000_000.0,
            0.0,
        )
    )
    img_cost = func.coalesce(UsageLog.images_count * ModelPrice.image_price, 0.0)
    return case(
        (
            row_is_priced_expr(),
            case((UsageLog.capability == "image", img_cost), else_=token_cost),
        ),
        else_=None,
    )


def sum_cost_expr():
    """聚合分组的参考总费用表达式（全未定价时返回 NULL）。"""
    return func.sum(row_cost_expr())


def sum_priced_tokens_expr():
    """聚合分组内已配置单价的 Token 总数。"""
    return func.coalesce(
        func.sum(case((row_is_priced_expr(), UsageLog.total_tokens), else_=0)),
        0,
    )


def sum_unpriced_tokens_expr():
    """聚合分组内未配置单价的 Token 总数。"""
    return func.coalesce(
        func.sum(case((row_is_priced_expr(), 0), else_=UsageLog.total_tokens)),
        0,
    )


def round_cost(val: Any) -> float | None:
    if val is None:
        return None
    try:
        return round(float(val), 4)
    except (TypeError, ValueError):
        return None


def compute_row_cost(log: UsageLog, price: ModelPrice | None) -> float | None:
    """Python 侧计算单条 UsageLog 的参考费用（元），供明细流水与 CSV 导出复用。"""
    if price is None:
        return None
    cap = str(log.capability or "llm").strip().lower()
    if cap == "image":
        if price.image_price is None:
            return None
        return round(int(log.images_count or 0) * float(price.image_price), 4)
    if cap == "embedding":
        if price.input_price_per_mtok is None:
            return None
        eff_prompt = int(log.prompt_tokens or 0) or int(log.total_tokens or 0)
        return round(eff_prompt * float(price.input_price_per_mtok) / 1_000_000.0, 4)

    if price.input_price_per_mtok is None and price.output_price_per_mtok is None:
        return None
    in_cost = (
        int(log.prompt_tokens or 0) * float(price.input_price_per_mtok) / 1_000_000.0
        if price.input_price_per_mtok is not None
        else 0.0
    )
    out_cost = (
        int(log.completion_tokens or 0) * float(price.output_price_per_mtok) / 1_000_000.0
        if price.output_price_per_mtok is not None
        else 0.0
    )
    return round(in_cost + out_cost, 4)
