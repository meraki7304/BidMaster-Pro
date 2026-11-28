"""密码哈希：PBKDF2-HMAC-SHA256，兼容历史无盐 SHA-256 并在验证通过后升级。

存储格式：`pbkdf2$<iterations>$<salt_hex>$<hash_hex>`；
历史格式：64 位十六进制的无盐 SHA-256（verify 命中后应调用 hash_password 重存）。
"""
from __future__ import annotations

import hashlib
import secrets

_ITERATIONS = 120_000


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, _ITERATIONS)
    return f"pbkdf2${_ITERATIONS}${salt.hex()}${digest.hex()}"


def verify_password(password: str, stored: str) -> bool:
    if stored.startswith("pbkdf2$"):
        try:
            _, iters, salt_hex, hash_hex = stored.split("$", 3)
            digest = hashlib.pbkdf2_hmac(
                "sha256", password.encode("utf-8"), bytes.fromhex(salt_hex), int(iters)
            )
            return secrets.compare_digest(digest.hex(), hash_hex)
        except (ValueError, TypeError):
            return False
    # 历史无盐 SHA-256
    return secrets.compare_digest(
        hashlib.sha256(password.encode("utf-8")).hexdigest(), stored
    )


def is_legacy_hash(stored: str) -> bool:
    return not stored.startswith("pbkdf2$")
