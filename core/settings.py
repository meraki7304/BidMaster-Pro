from __future__ import annotations

import os
import re
import sys
from pathlib import Path
from typing import Any

from pydantic import field_validator
from pydantic_settings import BaseSettings

REPO_ROOT = Path(__file__).resolve().parents[1]

LLM_PROTOCOLS: tuple[str, ...] = ("openai", "openai_responses", "anthropic")
EMBEDDING_PROTOCOLS: tuple[str, ...] = ("openai",)

_HEADER_NAME_RE = re.compile(r"^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$")
_FORBIDDEN_CUSTOM_HEADERS: frozenset[str] = frozenset({
    "host",
    "content-length",
    "transfer-encoding",
    "connection",
})
_SENSITIVE_HEADER_KEYWORDS: tuple[str, ...] = (
    "auth",
    "key",
    "token",
    "secret",
    "cookie",
    "pass",
)

_LLM_PROTOCOL_ALIASES: dict[str, str] = {
    "openai": "openai",
    "openai_chat": "openai",
    "chat_completions": "openai",
    "openai_responses": "openai_responses",
    "openai-responses": "openai_responses",
    "responses": "openai_responses",
    "anthropic": "anthropic",
    "claude": "anthropic",
}

_EMBEDDING_PROTOCOL_ALIASES: dict[str, str] = {
    "openai": "openai",
}


def normalize_llm_protocol(value: str | None) -> str:
    raw = (value or "").strip().lower()
    return _LLM_PROTOCOL_ALIASES.get(raw, "openai")


def normalize_embedding_protocol(value: str | None) -> str:
    raw = (value or "").strip().lower()
    return _EMBEDDING_PROTOCOL_ALIASES.get(raw, "openai")


def normalize_custom_headers(raw: Any) -> dict[str, str]:
    """清洗并校验自定义 HTTP 请求头，防 CRLF 注入与传输层保留头覆盖。"""
    pairs: list[tuple[str, str]] = []
    if isinstance(raw, dict):
        for k, v in raw.items():
            pairs.append((str(k or ""), "" if v is None else str(v)))
    elif isinstance(raw, list):
        for item in raw:
            if isinstance(item, dict):
                pairs.append((str(item.get("key") or item.get("name") or ""), str(item.get("value") or "")))

    cleaned: dict[str, str] = {}
    seen_lower: dict[str, str] = {}
    for raw_k, raw_v in pairs:
        key = raw_k.strip()
        val = raw_v.strip()
        if not key or not val:
            continue
        if "\r" in key or "\n" in key or "\r" in val or "\n" in val:
            continue
        if not _HEADER_NAME_RE.match(key):
            continue
        low = key.lower()
        if low in _FORBIDDEN_CUSTOM_HEADERS:
            continue
        prev_key = seen_lower.get(low)
        if prev_key and prev_key != key:
            cleaned.pop(prev_key, None)
        seen_lower[low] = key
        cleaned[key] = val
    return cleaned


def merge_http_headers(
    base: dict[str, str],
    custom_headers: dict[str, str] | None,
) -> dict[str, str]:
    """大小写不敏感合并自定义请求头到基础请求头中。"""
    merged = dict(base)
    normalized = normalize_custom_headers(custom_headers)
    if not normalized:
        return merged
    lower_to_existing = {k.lower(): k for k in merged}
    for key, val in normalized.items():
        existing = lower_to_existing.get(key.lower())
        if existing and existing != key:
            merged.pop(existing, None)
        merged[key] = val
        lower_to_existing[key.lower()] = key
    return merged


def redact_custom_header_secrets(text: str, custom_headers: dict[str, str] | None) -> str:
    """脱敏异常文本中可能出现的敏感自定义请求头值。"""
    sanitized = str(text or "")
    for key, val in normalize_custom_headers(custom_headers).items():
        if len(val) >= 4 and any(kw in key.lower() for kw in _SENSITIVE_HEADER_KEYWORDS):
            sanitized = sanitized.replace(val, "***")
    return sanitized


def get_bundle_root() -> Path:
    """返回只读打包资源根目录（templates/、skills/ 等）。

    PyInstaller 打包态优先使用 sys._MEIPASS，普通源码运行回退到仓库根 REPO_ROOT。
    """
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        return Path(meipass).resolve()
    return REPO_ROOT


class Settings(BaseSettings):
    app_name: str = "BidMaster Pro"
    debug: bool = True
    host: str = "0.0.0.0"
    port: int = 8000

    db_type: str = "sqlite"
    auth_enabled: str = "auto"
    database_url: str = "postgresql+asyncpg://postgres:postgres@localhost:5432/bidmaster"
    sqlite_path: str = "./data/bidmaster.db"

    redis_url: str = "redis://localhost:6379/0"
    chroma_dir: str = "./chroma_db"
    minio_endpoint: str = "localhost:9000"
    minio_access_key: str = "minioadmin"
    minio_secret_key: str = "minioadmin"
    minio_bucket: str = "bidmaster"
    projects_root: str = "./projects"
    uploads_dir: str = "./uploads"
    exports_dir: str = "./exports"
    checkpoints_dir: str = "./checkpoints"

    llm_protocol: str = "openai"
    llm_default_model: str = "deepseek/deepseek-chat"
    llm_api_key: str = ""
    llm_api_base: str = "https://api.deepseek.com"
    llm_fallback_modes: str = ""
    llm_max_retries: int = 3

    embedding_protocol: str = "openai"
    embedding_model: str = "text-embedding-v3"
    embedding_api_key: str = ""
    embedding_api_base: str = "https://dashscope.aliyuncs.com/compatible-mode/v1"

    @field_validator("llm_protocol", mode="before")
    @classmethod
    def _validate_llm_protocol(cls, v: object) -> str:
        return normalize_llm_protocol(None if v is None else str(v))

    @field_validator("embedding_protocol", mode="before")
    @classmethod
    def _validate_embedding_protocol(cls, v: object) -> str:
        return normalize_embedding_protocol(None if v is None else str(v))

    model_config = {
        "env_file": ".env",
        "env_file_encoding": "utf-8",
        "env_prefix": "BMP_",
        "extra": "ignore",
    }

    def _resolve_dir(self, value: str, default_value: str) -> Path:
        raw = (value or "").strip() or default_value
        p = Path(raw).expanduser()
        if p.is_absolute():
            return p.resolve()
        if p == Path(default_value):
            return (REPO_ROOT / p).resolve()
        return p.resolve()

    def get_projects_dir(self) -> Path:
        return self._resolve_dir(self.projects_root, "./projects")

    def get_uploads_dir(self) -> Path:
        return self._resolve_dir(self.uploads_dir, "./uploads")

    def get_exports_dir(self) -> Path:
        return self._resolve_dir(self.exports_dir, "./exports")

    def get_checkpoints_dir(self) -> Path:
        return self._resolve_dir(self.checkpoints_dir, "./checkpoints")

    def get_chroma_dir(self) -> Path:
        return self._resolve_dir(self.chroma_dir, "./chroma_db")

    def get_env_file_path(self) -> Path:
        return Path(_resolve_env_file()).resolve()

    def get_bundle_root(self) -> Path:
        return get_bundle_root()

    def effective_db_type(self) -> str:
        raw_type = (self.db_type or "").strip().lower()
        if raw_type in ("postgresql", "postgres"):
            return "postgresql"
        if raw_type in ("", "sqlite", "sqlite3"):
            return "sqlite"
        return "sqlite"

    def is_auth_required(self) -> bool:
        """判断是否启用账号登录与 RBAC 鉴权。

        - BMP_AUTH_ENABLED 显式真值（true/1/yes/on）返回 True；
        - BMP_AUTH_ENABLED 显式假值（false/0/no/off）返回 False；
        - 默认 auto：SQLite 个人单机模式返回 False（免登录直通），
          PostgreSQL 团队服务端模式返回 True（强制登录鉴权）。
        """
        raw = (self.auth_enabled or "auto").strip().lower()
        if raw in ("true", "1", "yes", "on"):
            return True
        if raw in ("false", "0", "no", "off"):
            return False
        return self.effective_db_type() != "sqlite"

    def get_database_url(self) -> str:
        db_type = self.effective_db_type()
        if db_type == "sqlite":
            raw_url = (self.database_url or "").strip()
            if raw_url.lower().startswith("sqlite"):
                if raw_url.lower().startswith("sqlite:///"):
                    url = "sqlite+aiosqlite:///" + raw_url[len("sqlite:///"):]
                elif raw_url.lower().startswith("sqlite://"):
                    url = "sqlite+aiosqlite://" + raw_url[len("sqlite://"):]
                elif raw_url.lower().startswith("sqlite+aiosqlite://"):
                    url = "sqlite+aiosqlite://" + raw_url[len("sqlite+aiosqlite://"):]
                else:
                    url = raw_url
                url_no_query, _, query = url.partition("?")
                if ":///" in url_no_query:
                    db_path_str = url_no_query.split(":///", 1)[1]
                    is_memory = (
                        not db_path_str
                        or db_path_str == ":memory:"
                        or "mode=memory" in query.lower()
                    )
                    if not is_memory:
                        Path(db_path_str).expanduser().parent.mkdir(parents=True, exist_ok=True)
                return url
            if (self.sqlite_path or "").strip() == ":memory:":
                return "sqlite+aiosqlite:///:memory:"
            resolved_path = self._resolve_dir(self.sqlite_path, "./data/bidmaster.db")
            resolved_path.parent.mkdir(parents=True, exist_ok=True)
            return f"sqlite+aiosqlite:///{resolved_path.as_posix()}"
        return self.database_url


_settings: Settings | None = None


def _resolve_env_file() -> str:
    env_file = (os.getenv("BMP_ENV_FILE") or "").strip()
    if env_file:
        return str(Path(env_file).expanduser())
    return str(REPO_ROOT / ".env")


def get_settings() -> Settings:
    global _settings
    if _settings is None:
        _settings = Settings(_env_file=_resolve_env_file())
    return _settings


def reset_settings() -> Settings:
    """丢弃缓存的配置单例并按当前 .env/环境变量重建。

    运行期修改 LLM 配置（写 .env 后）需要重建 settings 才能立即生效，
    否则 get_llm_gateway() 重建后仍读到旧值，表现为"改配置必须重启进程"。
    """
    global _settings
    _settings = Settings(_env_file=_resolve_env_file())
    return _settings
