"""标讯标题清洗与跨平台 MD5 指纹（content_id）去重工具。"""
from __future__ import annotations

import hashlib
import re

from services.news.html_cleaner import clean_inline_text

_STRIP_SYMBOLS = re.compile(r"[【】\[\]（）()\-—_《》<>「」『』·•:：,，.。!！?？\s]+")


def clean_title(title: str | None) -> str:
    """去除空白、括号及连接标点并转小写，消除不同平台转载时的前后缀符号差异。"""
    if not title:
        return ""
    # 先去掉源站高亮标签与 HTML 实体，保证列表原始标题与入库清洗后标题的指纹一致
    text = clean_inline_text(title)
    text = _STRIP_SYMBOLS.sub("", text)
    return text.lower()


def content_id(title: str | None) -> str:
    """计算清洗后标题的 32 位 MD5 指纹。"""
    cleaned = clean_title(title)
    if not cleaned:
        return ""
    return hashlib.md5(cleaned.encode("utf-8")).hexdigest()


def is_duplicate_fingerprint(existing_content_id: str | None, new_content_id: str | None) -> bool:
    """判断两条标讯是否命中同一标题指纹。"""
    if not existing_content_id or not new_content_id:
        return False
    return existing_content_id == new_content_id
