from __future__ import annotations

from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from services.models import Analysis


_KEY_POINT_CATEGORIES: tuple[str, ...] = (
    "mandatory_technical",
    "qualification_redlines",
    "scoring_points",
    "commercial_contract",
    "submission_format",
    "risk_clarification",
)


def _is_empty_value(value: Any) -> bool:
    return value is None or value == "" or value == [] or value == {}


def has_valid_clean_dimensions(raw_dims: Any) -> bool:
    """判断 15 维度字典是否包含至少 1 个有效非 error 维度（非 '_' 键、dict、不含 'error' 键且有非空字段）。"""
    if not isinstance(raw_dims, dict):
        return False
    for k, v in raw_dims.items():
        if str(k).startswith("_"):
            continue
        if not isinstance(v, dict) or "error" in v:
            continue
        if any(not _is_empty_value(fv) for fv in v.values()):
            return True
    return False


def has_valid_key_points(key_points: Any) -> bool:
    """判断 6 大类重点提炼字典是否包含至少 1 条有效条目（六空数组一律视为无效）。"""
    if not isinstance(key_points, dict):
        return False
    total = 0
    for cat in _KEY_POINT_CATEGORIES:
        items = key_points.get(cat)
        if isinstance(items, list):
            total += len(items)
    return total > 0


def has_valid_interpret_analysis(raw_dims: Any) -> bool:
    """统一判定 Analysis.dimensions 是否构成有效招标解读（_mandatory_extract 单独存在不计入）。"""
    if not isinstance(raw_dims, dict):
        return False
    return has_valid_clean_dimensions(raw_dims) or has_valid_key_points(raw_dims.get("_key_points"))


def _merge_clean_dimensions(old_dims: dict | None, new_dims: dict | None) -> dict:
    """字段级非破坏合并 15 维度：本轮为空或出错的字段不覆盖旧值，纯 error 维度不落库。"""
    merged: dict[str, Any] = (
        {
            k: v for k, v in old_dims.items()
            if not str(k).startswith("_") and isinstance(v, dict) and "error" not in v
        }
        if isinstance(old_dims, dict)
        else {}
    )
    if not isinstance(new_dims, dict):
        return merged

    for dim_id, new_val in new_dims.items():
        if str(dim_id).startswith("_"):
            continue
        old_val = merged.get(dim_id)
        new_ok = isinstance(new_val, dict) and "error" not in new_val
        old_ok = isinstance(old_val, dict) and "error" not in old_val

        if not new_ok:
            continue

        if not old_ok:
            merged[dim_id] = dict(new_val)
            continue

        combined = dict(old_val)
        for k, v in new_val.items():
            if _is_empty_value(v):
                continue
            combined[k] = v
        merged[dim_id] = combined
    return merged


def _merge_all_dimensions(old_dims: dict | None, new_dims: dict | None) -> dict:
    """合并 clean dimensions 及所有 '_' 内部键（如 _key_points, _mandatory_extract）。"""
    old_d = old_dims if isinstance(old_dims, dict) else {}
    new_d = new_dims if isinstance(new_dims, dict) else {}

    merged: dict[str, Any] = _merge_clean_dimensions(old_d, new_d)

    # 合并内部 '_' 键
    internal_keys = {
        k for k in list(old_d.keys()) + list(new_d.keys())
        if str(k).startswith("_")
    }
    for ik in internal_keys:
        old_v = old_d.get(ik)
        new_v = new_d.get(ik)
        if ik == "_key_points":
            old_valid = isinstance(old_v, dict) and has_valid_key_points(old_v)
            new_valid = isinstance(new_v, dict) and has_valid_key_points(new_v)
            if old_valid and new_valid:
                from services.interpret.skills.key_points_skill import merge_key_points

                merged[ik] = merge_key_points(old_v, new_v)
            elif new_valid:
                merged[ik] = dict(new_v)
            elif old_valid:
                merged[ik] = dict(old_v)
        else:
            if new_v is not None and not _is_empty_value(new_v):
                merged[ik] = dict(new_v) if isinstance(new_v, dict) else new_v
            elif old_v is not None and not _is_empty_value(old_v):
                merged[ik] = dict(old_v) if isinstance(old_v, dict) else old_v

    return merged


def _has_scoring_rows(matrix: Any) -> bool:
    return isinstance(matrix, dict) and isinstance(matrix.get("rows"), list) and len(matrix["rows"]) > 0


def _has_risk_entries(risk_flags: Any) -> bool:
    return isinstance(risk_flags, dict) and isinstance(risk_flags.get("risks"), list) and len(risk_flags["risks"]) > 0


async def upsert_analysis(
    db: AsyncSession,
    pid: str,
    *,
    dimensions: dict | None = None,
    scoring_matrix: dict | None = None,
    risk_flags: dict | None = None,
    sections: list | None = None,
    merge: bool = True,
) -> Analysis:
    """创建或更新项目 Analysis 记录（只 flush 不 commit，由调用方统一控制事务）。"""
    result = await db.execute(select(Analysis).where(Analysis.project_id == pid))
    analysis = result.scalar_one_or_none()

    if analysis is None:
        initial_dims = (
            _merge_all_dimensions({}, dimensions)
            if (merge and isinstance(dimensions, dict))
            else (dict(dimensions) if isinstance(dimensions, dict) else {})
        )
        analysis = Analysis(
            project_id=pid,
            dimensions=initial_dims,
            scoring_matrix=dict(scoring_matrix) if isinstance(scoring_matrix, dict) else {},
            risk_flags=dict(risk_flags) if isinstance(risk_flags, dict) else {},
            sections=list(sections) if isinstance(sections, list) else [],
        )
        db.add(analysis)
        await db.flush()
        return analysis

    if dimensions is not None:
        if merge:
            analysis.dimensions = _merge_all_dimensions(analysis.dimensions, dimensions)
        else:
            analysis.dimensions = dict(dimensions)

    if scoring_matrix is not None:
        if not merge or _has_scoring_rows(scoring_matrix) or not _has_scoring_rows(analysis.scoring_matrix):
            analysis.scoring_matrix = dict(scoring_matrix)

    if risk_flags is not None:
        if not merge or _has_risk_entries(risk_flags) or not _has_risk_entries(analysis.risk_flags):
            analysis.risk_flags = dict(risk_flags)

    if sections is not None:
        if not merge or len(sections) > 0 or not (analysis.sections or []):
            analysis.sections = list(sections)

    await db.flush()
    return analysis
