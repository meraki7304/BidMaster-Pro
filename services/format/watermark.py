"""企业证照原件动态水印引擎（纯本地 Pillow 合成，绝不修改原始证照文件）。

跨平台中文字体解析顺序：
1. macOS: STHeiti Medium/Light, Hiragino Sans GB, Supplemental/Songti
2. Windows: msyh.ttc, simhei.ttf, simsun.ttc
3. Linux: NotoSansCJK-Regular.ttc, wqy-zenhei.ttc 及 /usr/share/fonts 目录检索
4. 零系统字体兜底：pymupdf.Font("china-ss").buffer（内置 3.55MB CJK 字体直接载入 Pillow）
"""
from __future__ import annotations

import io
import logging
import math
import os
import sys
from functools import lru_cache
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

logger = logging.getLogger(__name__)

_MACOS_FONT_CANDIDATES: tuple[str, ...] = (
    "/System/Library/Fonts/STHeiti Medium.ttc",
    "/System/Library/Fonts/STHeiti Light.ttc",
    "/System/Library/Fonts/Hiragino Sans GB.ttc",
    "/System/Library/Fonts/Supplemental/Songti.ttc",
)

_WINDOWS_FONT_CANDIDATES: tuple[str, ...] = (
    "C:/Windows/Fonts/msyh.ttc",
    "C:/Windows/Fonts/simhei.ttf",
    "C:/Windows/Fonts/simsun.ttc",
)

_LINUX_FONT_CANDIDATES: tuple[str, ...] = (
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
    "/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc",
)

_LINUX_CJK_KEYWORDS: tuple[str, ...] = (
    "notosanscjk",
    "notoserifcjk",
    "notosanssc",
    "wqy-zenhei",
    "wqy-microhei",
    "sourcehansans",
    "simhei",
    "simsun",
    "msyh",
    "heiti",
    "droidsansfallback",
)


def default_watermark_text(project_name: str | None) -> str:
    """生成默认投标专用动态水印文案。"""
    cleaned = (project_name or "").strip() or "本项目"
    return f"仅供《{cleaned}》投标使用，他用无效"


def _iter_system_font_candidates() -> list[Path]:
    if sys.platform == "darwin":
        ordered = (*_MACOS_FONT_CANDIDATES, *_LINUX_FONT_CANDIDATES, *_WINDOWS_FONT_CANDIDATES)
    elif os.name == "nt":
        ordered = (*_WINDOWS_FONT_CANDIDATES, *_MACOS_FONT_CANDIDATES, *_LINUX_FONT_CANDIDATES)
    else:
        ordered = (*_LINUX_FONT_CANDIDATES, *_MACOS_FONT_CANDIDATES, *_WINDOWS_FONT_CANDIDATES)
    return [Path(p) for p in ordered]


def _discover_system_cjk_font_path() -> str | None:
    """按平台顺序查找可用的系统 CJK 字体路径。"""
    for candidate in _iter_system_font_candidates():
        try:
            if candidate.is_file():
                # 尝试加载验证字体可用性
                ImageFont.truetype(str(candidate), 24)
                return str(candidate)
        except Exception:
            continue

    # Linux/容器环境补充扫描 /usr/share/fonts
    linux_fonts_root = Path("/usr/share/fonts")
    if linux_fonts_root.is_dir():
        try:
            for root, _dirs, files in os.walk(linux_fonts_root):
                for fname in sorted(files):
                    low = fname.lower()
                    if not low.endswith((".ttc", ".ttf", ".otf")):
                        continue
                    if any(kw in low for kw in _LINUX_CJK_KEYWORDS):
                        full_path = Path(root) / fname
                        try:
                            ImageFont.truetype(str(full_path), 24)
                            return str(full_path)
                        except Exception:
                            continue
        except Exception:
            pass

    return None


@lru_cache(maxsize=1)
def _load_pymupdf_cjk_font_bytes() -> bytes:
    """读取 pymupdf 内置 china-ss 中文字体字节流，作为 100% 跨平台无系统字体兜底。"""
    import pymupdf

    font_obj = pymupdf.Font("china-ss")
    buf = bytes(font_obj.buffer)
    if not buf:
        raise RuntimeError("pymupdf china-ss 字体缓冲区为空")
    return buf


@lru_cache(maxsize=1)
def resolve_watermark_font_source() -> tuple[str, str]:
    """解析并缓存水印字体来源，返回 (source_kind, source_ref)。

    source_kind: 'system' | 'pymupdf_china_ss'
    """
    sys_path = _discover_system_cjk_font_path()
    if sys_path:
        return ("system", sys_path)
    # 验证内置 china-ss 可用
    _load_pymupdf_cjk_font_bytes()
    return ("pymupdf_china_ss", "china-ss")


def clear_watermark_font_cache() -> None:
    """清理字体解析缓存（供单元测试切换环境模拟使用）。"""
    resolve_watermark_font_source.cache_clear()
    load_cjk_watermark_font.cache_clear()


@lru_cache(maxsize=32)
def load_cjk_watermark_font(font_size: int) -> ImageFont.FreeTypeFont:
    """加载指定字号的 CJK TrueType/OpenType 水印字体（支持系统字体与 china-ss 内存兜底）。"""
    size = max(12, min(128, int(font_size)))
    kind, ref = resolve_watermark_font_source()
    if kind == "system":
        try:
            return ImageFont.truetype(ref, size)
        except Exception as exc:
            logger.warning("系统水印字体加载失败(%s)，回退 pymupdf china-ss: %s", ref, exc)
    buf = _load_pymupdf_cjk_font_bytes()
    return ImageFont.truetype(io.BytesIO(buf), size)


def apply_diagonal_watermark(
    src_image_path: Path,
    output_path: Path,
    watermark_text: str,
    *,
    angle: float = 30.0,
    color: tuple[int, int, int, int] = (180, 32, 32, 68),
    shadow_color: tuple[int, int, int, int] = (255, 255, 255, 45),
) -> Path:
    """对单张证照图片施加斜向（+30°）平铺半透明水印并写入新文件，绝不改动原图。"""
    src = Path(src_image_path)
    dst = Path(output_path)
    text = (watermark_text or "").strip()
    if not text:
        raise ValueError("watermark_text 不能为空")
    if not src.is_file():
        raise FileNotFoundError(f"原始证照图片不存在: {src}")

    dst.parent.mkdir(parents=True, exist_ok=True)

    with Image.open(src) as img:
        base = img.convert("RGBA")

    w, h = base.size
    if w <= 0 or h <= 0:
        raise ValueError("无效图片尺寸")

    # 按图片短边比例自适应字号（兼顾身份证小图与 A4 高清扫描件）
    short_side = min(w, h)
    font_size = max(18, min(56, int(short_side * 0.036)))
    font = load_cjk_watermark_font(font_size)

    # 测量单段水印文本尺寸
    probe_img = Image.new("RGBA", (10, 10), (0, 0, 0, 0))
    probe_draw = ImageDraw.Draw(probe_img)
    bbox = probe_draw.textbbox((0, 0), text, font=font)
    text_w = max(40, bbox[2] - bbox[0])
    text_h = max(18, bbox[3] - bbox[1])

    # 在对角线覆盖尺寸的透明大画布上绘制交错平铺文字，再整体旋转 +angle 并居中裁切
    diag = int(math.ceil(math.hypot(w, h))) + max(text_w, text_h)
    overlay_large = Image.new("RGBA", (diag, diag), (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay_large)

    step_x = int(text_w + max(60, font_size * 2.8))
    step_y = int(max(text_h * 4.2, font_size * 5.2, short_side * 0.19))

    row_idx = 0
    y = -text_h
    while y < diag + text_h:
        x_offset = (step_x // 2) if (row_idx % 2 == 1) else 0
        x = -text_w + x_offset
        while x < diag + text_w:
            # 浅色微阴影增强深色/浅色底图可读性
            draw.text((x + 1, y + 1), text, font=font, fill=shadow_color)
            draw.text((x, y), text, font=font, fill=color)
            x += step_x
        y += step_y
        row_idx += 1

    rotated = overlay_large.rotate(angle, resample=Image.Resampling.BICUBIC, expand=False)
    crop_left = max(0, (rotated.width - w) // 2)
    crop_top = max(0, (rotated.height - h) // 2)
    overlay = rotated.crop((crop_left, crop_top, crop_left + w, crop_top + h))

    composited = Image.alpha_composite(base, overlay)
    # 导出为不带透明黑底干扰的 RGB PNG（白底合成），Word/PDF 兼容性最佳
    white_bg = Image.new("RGBA", (w, h), (255, 255, 255, 255))
    flattened = Image.alpha_composite(white_bg, composited).convert("RGB")
    flattened.save(str(dst), format="PNG", optimize=True)
    return dst
