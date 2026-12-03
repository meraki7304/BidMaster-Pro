from __future__ import annotations

import ipaddress
import os
import re
import sys
from collections.abc import Sequence
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from pydantic_settings import BaseSettings

REPO_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_LOOPBACK_HOST = "127.0.0.1"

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


def normalize_bind_host(host: str | None) -> str:
    """规范化监听地址文本；对带方括号的 IPv6 字面量（如 [::1]、[::]）去掉外层方括号。"""
    raw = (host or "").strip()
    if raw.startswith("[") and raw.endswith("]"):
        inner = raw[1:-1].strip()
        try:
            ip = ipaddress.ip_address(inner)
            if ip.version == 6:
                return inner
        except ValueError:
            return raw
    return raw


def is_loopback_host(host: str | None) -> bool:
    """判断监听地址是否严格属于本机回环地址（127.0.0.1 / 127.0.0.0/8 / localhost / ::1 / [::1]）。"""
    raw = (host or "").strip().lower()
    if not raw:
        return False
    if raw.rstrip(".") == "localhost":
        return True
    if raw.startswith("[") and raw.endswith("]"):
        inner = raw[1:-1].strip()
        if not inner:
            return False
        try:
            ip = ipaddress.ip_address(inner)
        except ValueError:
            return False
        if ip.version != 6:
            return False
    else:
        try:
            ip = ipaddress.ip_address(raw)
        except ValueError:
            return False
    if ip.is_loopback:
        return True
    ipv4_mapped = getattr(ip, "ipv4_mapped", None)
    return bool(ipv4_mapped and ipv4_mapped.is_loopback)


def extract_cli_bind_host(argv: Sequence[str] | None = None) -> str | None:
    """从进程命令行参数（如 uvicorn --host 0.0.0.0）提取显式监听地址。"""
    args = list(sys.argv[1:] if argv is None else argv)
    found: str | None = None
    idx = 0
    while idx < len(args):
        token = str(args[idx])
        if token == "--":
            break
        if token == "--host":
            if idx + 1 < len(args):
                candidate = str(args[idx + 1]).strip()
                # uvicorn 将空串 --host "" 视为绑定全部网卡（INADDR_ANY / 0.0.0.0）
                found = candidate if candidate else "0.0.0.0"
            idx += 2
            continue
        if token.startswith("--host="):
            candidate = token.split("=", 1)[1].strip()
            found = candidate if candidate else "0.0.0.0"
        idx += 1
    return found


class Settings(BaseSettings):
    debug: bool = True

    host: str = ""
    db_type: str = "sqlite"
    auth_enabled: str = "auto"
    session_ttl_seconds: int = 86400
    password_login_enabled: bool = True
    cors_origins: str = "*"

    # 飞书 OAuth 2.0 网页应用登录配置（仅团队服务端鉴权模式生效）
    feishu_enabled: bool = False
    feishu_app_id: str = ""
    feishu_app_secret: str = ""
    feishu_redirect_uri: str = ""
    feishu_allowed_tenant_key: str = ""
    feishu_auto_provision: bool = True
    feishu_auto_link_email: bool = False
    feishu_default_role: str = "member"
    feishu_scope: str = ""
    feishu_authorize_url: str = "https://accounts.feishu.cn/open-apis/authen/v1/authorize"
    feishu_api_base: str = "https://open.feishu.cn"

    database_url: str = "postgresql+asyncpg://postgres:postgres@localhost:5432/bidmaster"
    sqlite_path: str = "./data/bidmaster.db"

    data_dir: str = ""
    chroma_dir: str = "./chroma_db"
    projects_root: str = "./projects"
    uploads_dir: str = "./uploads"
    exports_dir: str = "./exports"
    checkpoints_dir: str = "./checkpoints"
    company_assets_dir: str = "./data/company_assets"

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
            raw_data_dir = (self.data_dir or "").strip()
            if raw_data_dir:
                return (Path(raw_data_dir).expanduser().resolve() / p).resolve()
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

    def get_company_assets_dir(self) -> Path:
        return self._resolve_dir(self.company_assets_dir, "./data/company_assets")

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

    def resolve_bind_host(self, cli_host: str | None = None) -> str:
        """解析实际监听地址（优先级：显式 CLI 参数 > BMP_HOST > 默认 127.0.0.1）。

        免登录模式下未显式指定监听地址时默认一律绑定本机回环地址 127.0.0.1；
        开启鉴权模式下未显式指定监听地址时同样默认回环绑定，需对外监听请显式指定 --host 或 BMP_HOST。
        """
        if cli_host is not None:
            candidate = normalize_bind_host(str(cli_host))
            if candidate:
                return candidate
        configured = normalize_bind_host(self.host)
        if configured:
            return configured
        return DEFAULT_LOOPBACK_HOST

    def validate_network_exposure(self, bind_host: str | None = None) -> str:
        """校验监听地址与鉴权策略是否安全一致，返回最终规范化的监听地址。

        - 本机回环地址（127.0.0.1 / localhost / ::1 / [::1] 等）始终允许；
        - 非回环地址（0.0.0.0 / :: / 局域网网卡 IP 等）必须开启鉴权（is_auth_required() == True），
          否则拒绝启动并给出清晰修复提示（改绑 127.0.0.1 或开启 BMP_AUTH_ENABLED=true）。
        """
        resolved_host = self.resolve_bind_host(bind_host)
        if not is_loopback_host(resolved_host) and not self.is_auth_required():
            db_type = self.effective_db_type()
            auth_setting = (self.auth_enabled or "auto").strip() or "auto"
            raise ValueError(
                f"安全拦截：当前处于免登录模式（db_type={db_type}, BMP_AUTH_ENABLED={auth_setting}），"
                f"禁止监听非回环地址 {resolved_host}。"
                "请将监听地址改为本机回环地址（例如 --host 127.0.0.1 或 BMP_HOST=127.0.0.1），"
                "或开启登录鉴权（设置 BMP_AUTH_ENABLED=true，或使用 PostgreSQL 团队模式且不关闭鉴权）后再对外监听。"
            )
        return resolved_host

    def get_session_ttl_seconds(self) -> int:
        """返回合法范围内的会话有效期（最少 5 分钟，最多 30 天，默认 24 小时）。"""
        raw = int(self.session_ttl_seconds or 86400)
        return max(300, min(raw, 86400 * 30))

    def get_cors_origins(self) -> list[str]:
        """解析允许的 CORS 源列表（默认 ['*']，外网部署建议配置为实际访问域名）。"""
        raw = (self.cors_origins or "").strip()
        if not raw or raw == "*":
            return ["*"]
        origins = [item.strip().rstrip("/") for item in raw.split(",") if item.strip()]
        return origins or ["*"]

    def get_feishu_allowed_tenant_keys(self) -> set[str]:
        """返回允许登录的飞书企业 tenant_key 白名单集合（逗号分隔）。"""
        raw = (self.feishu_allowed_tenant_key or "").strip()
        if not raw:
            return set()
        return {item.strip() for item in raw.split(",") if item.strip()}

    def is_feishu_configured(self) -> bool:
        """判断飞书 OAuth2 基础凭证与回调地址是否配置完整且格式合法。"""
        if not self.feishu_enabled:
            return False
        if not (self.feishu_app_id or "").strip() or not (self.feishu_app_secret or "").strip():
            return False
        redirect_uri = (self.feishu_redirect_uri or "").strip()
        if not redirect_uri:
            return False
        parsed = urlparse(redirect_uri)
        return parsed.scheme in ("http", "https") and bool(parsed.netloc)

    def is_feishu_login_active(self) -> bool:
        """飞书登录仅在开启鉴权模式且凭证配置完整时启用。"""
        return self.is_auth_required() and self.is_feishu_configured()

    def is_password_login_active(self) -> bool:
        """是否开放邮箱密码登录；仅当飞书登录已有效启用时才允许关闭密码登录，防止管理员被锁死。"""
        if self.password_login_enabled:
            return True
        return not self.is_feishu_login_active()

    def get_feishu_frontend_origin(self) -> str:
        """从已配置的 BMP_FEISHU_REDIRECT_URI 提取受信任的前端源（防 Host 注入与开放重定向）。"""
        parsed = urlparse((self.feishu_redirect_uri or "").strip())
        if parsed.scheme in ("http", "https") and parsed.netloc:
            return f"{parsed.scheme}://{parsed.netloc}"
        return ""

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
    """丢弃缓存的配置单例并按当前环境变量 / .env 文件重建。

    主要用于单元测试隔离或在运行期变更基础设施环境变量（如 BMP_DATA_DIR、
    BMP_DB_TYPE、BMP_AUTH_ENABLED 等）后立即生效。
    """
    global _settings
    _settings = Settings(_env_file=_resolve_env_file())
    return _settings
