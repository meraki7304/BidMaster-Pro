from __future__ import annotations

import os
import sys
from pathlib import Path

from pydantic import field_validator
from pydantic_settings import BaseSettings

REPO_ROOT = Path(__file__).resolve().parents[1]

LLM_PROTOCOLS: tuple[str, ...] = ("openai", "openai_responses", "anthropic")
EMBEDDING_PROTOCOLS: tuple[str, ...] = ("openai",)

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


def normalize_embedding_mode(value: str | None) -> str:
    """Embedding 统一走 OpenAI 兼容 API（含云端 API 与本机 Ollama），历史 local 值安全归一为 api。"""
    return "api"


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
    mysql_host: str = "localhost"
    mysql_port: int = 3306
    mysql_user: str = "root"
    mysql_password: str = "root"
    mysql_database: str = "bidmaster"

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
    llm_fallback_modes: str = "ollama/qwen2.5"
    llm_max_retries: int = 3

    embedding_mode: str = "api"
    embedding_protocol: str = "openai"
    embedding_model: str = "text-embedding-v3"
    embedding_api_key: str = ""
    embedding_api_base: str = "https://dashscope.aliyuncs.com/compatible-mode/v1"

    @field_validator("llm_protocol", mode="before")
    @classmethod
    def _validate_llm_protocol(cls, v: object) -> str:
        return normalize_llm_protocol(None if v is None else str(v))

    @field_validator("embedding_mode", mode="before")
    @classmethod
    def _validate_embedding_mode(cls, v: object) -> str:
        return normalize_embedding_mode(None if v is None else str(v))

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
        if raw_type == "mysql":
            return "mysql"
        if raw_type in ("", "sqlite", "sqlite3"):
            return "sqlite"
        return "sqlite"

    def is_auth_required(self) -> bool:
        """判断是否启用账号登录与 RBAC 鉴权。

        - BMP_AUTH_ENABLED 显式真值（true/1/yes/on）返回 True；
        - BMP_AUTH_ENABLED 显式假值（false/0/no/off）返回 False；
        - 默认 auto：SQLite 个人单机模式返回 False（免登录直通），
          PostgreSQL / MySQL 团队服务端模式返回 True（强制登录鉴权）。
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
        if db_type == "mysql":
            return (
                f"mysql+aiomysql://{self.mysql_user}:{self.mysql_password}"
                f"@{self.mysql_host}:{self.mysql_port}/{self.mysql_database}"
                f"?charset=utf8mb4"
            )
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
