#!/usr/bin/env python3
"""
BidMaster Pro 开发端全栈启动脚本
默认一次编排拉起：FastAPI 服务端后台 + Vite 前端开发服 + Electron 桌面客户端。
默认直接使用本地 SQLite 单机模式（./data/bidmaster.db），零外部数据库依赖；
同时支持 --db postgresql 连接服务端 PostgreSQL，以及 --web-only（浏览器 Web 端调试）/ --backend-only（纯后端）。
"""

from __future__ import annotations

import argparse
import asyncio
import atexit
import importlib.util
import ipaddress
import json
import os
import re
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable
from urllib.parse import unquote, urlparse

BASE_DIR = Path(__file__).resolve().parent
DESKTOP_DIR = BASE_DIR / "packages" / "desktop"
DEFAULT_BIND_HOST = "127.0.0.1"
DEFAULT_SQLITE_PATH = "./data/bidmaster.db"
DEFAULT_PG_URL = "postgresql+asyncpg://postgres:postgres@localhost:5432/bidmaster"
BACKEND_READY_TIMEOUT = 25.0
VITE_READY_TIMEOUT = 30.0
POLL_INTERVAL = 0.5


@dataclass(frozen=True)
class LaunchMode:
    name: str  # "fullstack" | "backend-only" | "web-only"
    start_backend: bool
    start_vite: bool
    start_electron: bool


@dataclass
class DatabaseResolution:
    db_mode: str  # "sqlite" | "postgresql"
    env_overrides: dict[str, str] = field(default_factory=dict)
    pg_ready: bool = True
    sqlite_display_path: str = DEFAULT_SQLITE_PATH


@dataclass
class ProcessSpec:
    name: str  # "backend" | "vite" | "electron"
    label: str
    cmd: list[str]
    cwd: Path
    env_overrides: dict[str, str] = field(default_factory=dict)
    env_unset: tuple[str, ...] = ()


def _configure_stdio() -> None:
    """确保 Windows 控制台在非 UTF-8 代码页下也能安全输出提示字符。"""
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="start.py",
        description=(
            "BidMaster Pro 开发端全栈启动脚本（默认同时启动 FastAPI 后端 + Vite 前端 + Electron 桌面客户端）"
        ),
    )
    mode_group = parser.add_mutually_exclusive_group()
    mode_group.add_argument(
        "--backend-only",
        action="store_true",
        help="仅启动 FastAPI 后端服务（兼容纯后端调试）",
    )
    mode_group.add_argument(
        "--web-only",
        action="store_true",
        help="启动 FastAPI 后端 + Vite Web 开发服（浏览器直接调试 Web 端，不拉起 Electron 窗口）",
    )

    parser.add_argument(
        "--db",
        choices=["sqlite", "postgresql"],
        default="sqlite",
        help="数据库模式（默认 sqlite 本地单机；团队服务端源码调试可指定 postgresql）",
    )
    parser.add_argument(
        "--host",
        default=None,
        help="服务监听地址（未指定时默认使用 BMP_HOST 或 127.0.0.1；监听非回环地址需开启登录鉴权）",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=8000,
        help="后端服务监听端口（默认 8000）",
    )
    parser.add_argument(
        "--vite-port",
        type=int,
        default=5173,
        help="Vite 前端开发服监听端口（默认 5173）",
    )
    parser.add_argument(
        "--no-reload",
        action="store_true",
        help="关闭 uvicorn 热重载（生产或非调试场景推荐）",
    )
    parser.add_argument(
        "-y",
        "--yes",
        action="store_true",
        help="跳过交互确认（如缺少依赖时自动安装）",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="仅打印将要拉起的全部进程命令与关键环境变量并退出（不实际启动）",
    )
    parser.add_argument(
        "--no-pause",
        action="store_true",
        help="供 start.bat / start.sh / start.command 使用：退出时不暂停等待按键",
    )
    return parser


def resolve_launch_mode(args: argparse.Namespace) -> LaunchMode:
    """根据 CLI 参数确定本次启动编排模式。"""
    if getattr(args, "backend_only", False):
        return LaunchMode(
            name="backend-only",
            start_backend=True,
            start_vite=False,
            start_electron=False,
        )
    if getattr(args, "web_only", False):
        return LaunchMode(
            name="web-only",
            start_backend=True,
            start_vite=True,
            start_electron=False,
        )
    return LaunchMode(
        name="fullstack",
        start_backend=True,
        start_vite=True,
        start_electron=True,
    )


def check_python_version() -> bool:
    """检查 Python 版本（需 >= 3.12，与 pyproject.toml 对齐）"""
    version = sys.version_info
    if version < (3, 12):
        print(f"❌ Python 版本过低: {version.major}.{version.minor}.{version.micro}")
        print("   需要 Python 3.12+（与 pyproject.toml requires-python 一致）")
        return False
    print(f"✅ Python 版本: {version.major}.{version.minor}.{version.micro}")
    return True


def get_env_file_path() -> Path:
    """获取当前生效的 .env 路径（支持 BMP_ENV_FILE）"""
    custom = os.environ.get("BMP_ENV_FILE", "").strip()
    if custom:
        path = Path(custom).expanduser()
        return path if path.is_absolute() else (BASE_DIR / path).resolve()
    return BASE_DIR / ".env"


def check_env_file(env_path: Path, *, create_if_missing: bool = True) -> bool:
    """检查 .env 文件；默认路径缺失时使用内置默认配置，不再自动复制 .env.example。"""
    _ = create_if_missing  # 保留参数以兼容外部调用
    if env_path.exists():
        print(f"✅ 环境配置文件存在: {env_path.name}")
        return True

    custom_env = os.environ.get("BMP_ENV_FILE", "").strip()
    is_default_path = (
        env_path == BASE_DIR / ".env"
        or env_path.resolve() == (BASE_DIR / ".env").resolve()
    )
    if is_default_path and not custom_env:
        print("ℹ️ 未检测到 .env，将使用内置默认配置")
        return True

    print(f"❌ 指定的环境配置文件不存在: {env_path}")
    return False


def load_env_file_values(env_path: Path) -> dict[str, str]:
    """解析 .env 键值，优先使用 python-dotenv，缺依赖时回退内置解析"""
    if not env_path.exists():
        return {}
    try:
        from dotenv import dotenv_values

        raw = dotenv_values(env_path)
        return {k: v for k, v in raw.items() if k and v is not None}
    except Exception:
        pass

    values: dict[str, str] = {}
    for raw_line in env_path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        if line.startswith("export "):
            line = line[len("export ") :].strip()
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
            val = val[1:-1]
        if key:
            values[key] = val
    return values


def get_config_value(key: str, env_values: dict[str, str], default: str = "") -> str:
    """按 进程环境变量 > .env > 默认值 读取配置项"""
    env_val = os.environ.get(key)
    if env_val is not None and env_val.strip() != "":
        return env_val.strip()
    file_val = env_values.get(key)
    if file_val is not None and file_val.strip() != "":
        return file_val.strip()
    return default


def resolve_db_mode(cli_db: str) -> str:
    """解析目标数据库模式（仅支持 sqlite 或 postgresql）。"""
    return "postgresql" if cli_db == "postgresql" else "sqlite"


def resolve_sqlite_path(env_values: dict[str, str]) -> Path | None:
    """解析 SQLite 文件路径（内存库返回 None）"""
    raw_url = get_config_value("BMP_DATABASE_URL", env_values)
    if raw_url.lower().startswith("sqlite"):
        if ":memory:" in raw_url.lower():
            return None
        idx = raw_url.find(":///")
        if idx != -1:
            path_str = raw_url[idx + 4 :].split("?", 1)[0]
        else:
            path_str = urlparse(raw_url).path
        if os.name == "nt" and re.match(r"^/[A-Za-z]:/", path_str):
            path_str = path_str[1:]
        path = Path(unquote(path_str)).expanduser()
        return path.resolve() if path.is_absolute() else (BASE_DIR / path).resolve()

    raw_sqlite_path = get_config_value("BMP_SQLITE_PATH", env_values, DEFAULT_SQLITE_PATH)
    if raw_sqlite_path == ":memory:":
        return None
    path = Path(raw_sqlite_path).expanduser()
    return path.resolve() if path.is_absolute() else (BASE_DIR / path).resolve()


def prepare_sqlite(env_values: dict[str, str], *, create_dir: bool = True) -> None:
    """准备 SQLite 目录并打印单机模式提示"""
    sqlite_path = resolve_sqlite_path(env_values)
    if sqlite_path is None:
        print("✅ 数据库模式: SQLite 单机模式 (:memory:)，无需 PostgreSQL / Docker")
        return
    if create_dir:
        sqlite_path.parent.mkdir(parents=True, exist_ok=True)
    print(f"✅ 数据库模式: SQLite 单机模式 ({sqlite_path})，无需 PostgreSQL / Docker")


def parse_postgres_url(database_url: str) -> dict[str, str | int]:
    """使用 urllib.parse.urlparse 解析 PostgreSQL 连接参数"""
    parsed = urlparse(database_url)
    host = parsed.hostname or "localhost"
    port = parsed.port or 5432
    user = unquote(parsed.username) if parsed.username else "postgres"
    password = unquote(parsed.password) if parsed.password else "postgres"
    dbname = unquote((parsed.path or "").lstrip("/")) or "bidmaster"
    return {
        "host": host,
        "port": port,
        "user": user,
        "password": password,
        "dbname": dbname,
    }


def _check_and_create_pg_psycopg2(pg_cfg: dict[str, str | int]) -> bool:
    import psycopg2
    from psycopg2 import sql

    host = str(pg_cfg["host"])
    port = int(pg_cfg["port"])
    user = str(pg_cfg["user"])
    password = str(pg_cfg["password"])
    dbname = str(pg_cfg["dbname"])

    conn = psycopg2.connect(
        host=host,
        port=port,
        user=user,
        password=password,
        database="postgres",
        connect_timeout=5,
    )
    try:
        conn.autocommit = True
        print(f"✅ PostgreSQL 连接成功 ({host}:{port})")
        with conn.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_database WHERE datname = %s", (dbname,))
            if not cur.fetchone():
                print(f"   正在创建数据库 {dbname}...")
                cur.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(dbname)))
                print(f"✅ 数据库 {dbname} 创建成功")
            else:
                print(f"✅ 数据库 {dbname} 已存在")
        return True
    finally:
        conn.close()


async def _check_and_create_pg_asyncpg(pg_cfg: dict[str, str | int]) -> bool:
    import asyncpg

    host = str(pg_cfg["host"])
    port = int(pg_cfg["port"])
    user = str(pg_cfg["user"])
    password = str(pg_cfg["password"])
    dbname = str(pg_cfg["dbname"])

    conn = await asyncpg.connect(
        host=host,
        port=port,
        user=user,
        password=password,
        database="postgres",
        timeout=5,
    )
    try:
        print(f"✅ PostgreSQL 连接成功 ({host}:{port})")
        exists = await conn.fetchval(
            "SELECT 1 FROM pg_database WHERE datname = $1", dbname
        )
        if not exists:
            safe_ident = '"' + dbname.replace('"', '""') + '"'
            print(f"   正在创建数据库 {dbname}...")
            await conn.execute(f"CREATE DATABASE {safe_ident}")
            print(f"✅ 数据库 {dbname} 创建成功")
        else:
            print(f"✅ 数据库 {dbname} 已存在")
        return True
    finally:
        await conn.close()


def check_and_prepare_postgres(env_values: dict[str, str]) -> bool:
    """检查 PostgreSQL 连通性并自动创建目标数据库"""
    db_url = get_config_value("BMP_DATABASE_URL", env_values, DEFAULT_PG_URL)
    pg_cfg = parse_postgres_url(db_url)
    print(
        f"🗄️ 数据库模式: PostgreSQL ({pg_cfg['host']}:{pg_cfg['port']}/{pg_cfg['dbname']})"
    )

    try:
        if importlib.util.find_spec("psycopg2") is not None:
            return _check_and_create_pg_psycopg2(pg_cfg)
        if importlib.util.find_spec("asyncpg") is not None:
            return asyncio.run(_check_and_create_pg_asyncpg(pg_cfg))
        print("⚠️ 未安装 psycopg2 或 asyncpg，跳过 PostgreSQL 预检查")
        return False
    except Exception as e:
        print(f"⚠️ PostgreSQL 连接或建库失败 ({pg_cfg['host']}:{pg_cfg['port']}): {e}")
        print("   请确保 PostgreSQL 已启动且 BMP_DATABASE_URL 配置正确")
        return False


def _fallback_normalize_bind_host(host: str | None) -> str:
    """无 core.settings 依赖时的监听地址规范化兜底。"""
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


def _fallback_is_loopback_host(host: str | None) -> bool:
    """无 core.settings 依赖时的回环地址判定兜底。"""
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


def _fallback_is_auth_required(db_mode: str, auth_enabled: str) -> bool:
    raw = (auth_enabled or "auto").strip().lower()
    if raw in ("true", "1", "yes", "on"):
        return True
    if raw in ("false", "0", "no", "off"):
        return False
    return resolve_db_mode(db_mode) != "sqlite"


def _resolve_effective_runtime_auth(
    *,
    db_mode: str | None = None,
    db_resolution: DatabaseResolution | None = None,
    env_values: dict[str, str] | None = None,
) -> tuple[str, str, str]:
    """返回运行期生效的 (db_mode, auth_enabled, configured_host)。"""
    effective_env_values = (
        load_env_file_values(get_env_file_path()) if env_values is None else env_values
    )
    if db_mode is not None:
        effective_db_mode = resolve_db_mode(db_mode)
    elif db_resolution is not None:
        effective_db_mode = resolve_db_mode(db_resolution.db_mode)
    else:
        effective_db_mode = resolve_db_mode(
            get_config_value("BMP_DB_TYPE", effective_env_values, "sqlite")
        )

    if db_resolution is not None and "BMP_AUTH_ENABLED" in db_resolution.env_overrides:
        effective_auth_enabled = (db_resolution.env_overrides["BMP_AUTH_ENABLED"] or "auto").strip() or "auto"
    else:
        effective_auth_enabled = get_config_value("BMP_AUTH_ENABLED", effective_env_values, "auto")

    configured_host = get_config_value("BMP_HOST", effective_env_values, "")
    return effective_db_mode, effective_auth_enabled, configured_host


def resolve_and_validate_bind_host(
    cli_host: str | None = None,
    *,
    db_mode: str | None = None,
    db_resolution: DatabaseResolution | None = None,
    env_values: dict[str, str] | None = None,
) -> str:
    """解析并校验本次启动的监听地址与鉴权一致性。

    优先委托 core.settings.Settings.validate_network_exposure 执行统一规则；
    在首次运行尚未安装第三方依赖（pydantic_settings）时使用等价内置校验兜底。
    """
    effective_db_mode, effective_auth_enabled, configured_host = _resolve_effective_runtime_auth(
        db_mode=db_mode,
        db_resolution=db_resolution,
        env_values=env_values,
    )

    try:
        from core.settings import Settings

        settings = Settings(
            _env_file=None,
            db_type=effective_db_mode,
            auth_enabled=effective_auth_enabled,
            host=configured_host,
        )
        return settings.validate_network_exposure(cli_host)
    except ImportError:
        pass

    candidate = _fallback_normalize_bind_host(cli_host) if cli_host is not None else ""
    resolved_host = candidate or _fallback_normalize_bind_host(configured_host) or DEFAULT_BIND_HOST
    if not _fallback_is_loopback_host(resolved_host) and not _fallback_is_auth_required(
        effective_db_mode, effective_auth_enabled
    ):
        raise ValueError(
            f"安全拦截：当前处于免登录模式（db_type={effective_db_mode}, BMP_AUTH_ENABLED={effective_auth_enabled}），"
            f"禁止监听非回环地址 {resolved_host}。"
            "请将监听地址改为本机回环地址（例如 --host 127.0.0.1 或 BMP_HOST=127.0.0.1），"
            "或开启登录鉴权（设置 BMP_AUTH_ENABLED=true，或使用 PostgreSQL 团队模式且不关闭鉴权）后再对外监听。"
        )
    return resolved_host


def _resolve_probe_url_host(bind_host: str) -> str:
    """将监听地址映射为本机探测/代理可用的 URL 主机部分。"""
    normalized = _fallback_normalize_bind_host(bind_host)
    if normalized in ("", "0.0.0.0", "127.0.0.1", "localhost"):
        return "127.0.0.1"
    if normalized in ("::", "::1"):
        return "[::1]"
    if ":" in normalized:
        return f"[{normalized}]"
    return normalized


def _format_display_host(bind_host: str) -> str:
    """格式化终端提示中的 HTTP URL 主机显示文本。"""
    normalized = _fallback_normalize_bind_host(bind_host)
    if normalized in ("", "0.0.0.0", "::"):
        return "localhost"
    if ":" in normalized:
        return f"[{normalized}]"
    return normalized


def resolve_database_runtime(
    cli_db: str,
    env_values: dict[str, str],
    *,
    pg_checker: Callable[[dict[str, str]], bool] | None = None,
) -> DatabaseResolution:
    """解析运行期实际使用的数据库模式与子进程环境变量覆盖项。

    - 默认 `--db sqlite` 直接走本地 SQLite 单机模式（不探测 PostgreSQL），在不修改用户
      `.env` 的前提下向后端子进程注入 `BMP_DB_TYPE=sqlite` 与当前生效的 `BMP_AUTH_ENABLED`
      （未显式配置时为 `auto`，即 SQLite 免登录；显式配置 `true` 时保留鉴权），
      并在存在非 SQLite 的 `BMP_DATABASE_URL` 时覆盖注入 `BMP_DATABASE_URL=""`。
    - 显式传入 `--db postgresql` 时检查 PostgreSQL 连通性并建库，不可达则报错退出。
    """
    target_mode = resolve_db_mode(cli_db)
    sqlite_display = get_config_value("BMP_SQLITE_PATH", env_values, DEFAULT_SQLITE_PATH)
    auth_enabled = get_config_value("BMP_AUTH_ENABLED", env_values, "auto")

    if target_mode == "sqlite":
        env_overrides: dict[str, str] = {
            "BMP_DB_TYPE": "sqlite",
            "BMP_AUTH_ENABLED": auth_enabled,
        }
        raw_url = get_config_value("BMP_DATABASE_URL", env_values)
        if raw_url and not raw_url.lower().startswith("sqlite"):
            env_overrides["BMP_DATABASE_URL"] = ""
        return DatabaseResolution(
            db_mode="sqlite",
            env_overrides=env_overrides,
            pg_ready=True,
            sqlite_display_path=sqlite_display,
        )

    checker = check_and_prepare_postgres if pg_checker is None else pg_checker
    pg_ok = checker(env_values)
    if not pg_ok:
        print("❌ PostgreSQL 未就绪，请先启动 PostgreSQL（例如 docker compose up -d postgres）或改用默认 --db sqlite")

    return DatabaseResolution(
        db_mode="postgresql",
        env_overrides={
            "BMP_DB_TYPE": "postgresql",
            "BMP_AUTH_ENABLED": auth_enabled,
        },
        pg_ready=pg_ok,
        sqlite_display_path=sqlite_display,
    )


def check_dependencies(db_mode: str) -> bool:
    """检查关键 Python 依赖"""
    required = [
        ("fastapi", "FastAPI"),
        ("uvicorn", "Uvicorn"),
        ("sqlalchemy", "SQLAlchemy"),
        ("pydantic", "Pydantic"),
        ("litellm", "LiteLLM"),
    ]
    if db_mode == "sqlite":
        required.append(("aiosqlite", "aiosqlite"))
    elif db_mode == "postgresql":
        required.append(("asyncpg", "asyncpg"))

    missing = []
    for module, name in required:
        if importlib.util.find_spec(module) is None:
            missing.append(name)
            print(f"❌ 缺少依赖: {name}")
        else:
            print(f"✅ 依赖已安装: {name}")

    return len(missing) == 0


def install_dependencies() -> bool:
    """安装 Python 依赖"""
    print("\n📦 正在安装 Python 依赖...")
    result = subprocess.run(
        [sys.executable, "-m", "pip", "install", "-e", "."],
        cwd=BASE_DIR,
    )
    return result.returncode == 0


def _find_node_tool(tool_name: str) -> str | None:
    """查找 Node 生态命令行工具（兼容 Windows .cmd/.exe）"""
    if os.name == "nt":
        for candidate in (f"{tool_name}.cmd", f"{tool_name}.exe", tool_name):
            found = shutil.which(candidate)
            if found:
                return found
        return None
    return shutil.which(tool_name)


def check_desktop_environment(
    desktop_dir: Path = DESKTOP_DIR,
    *,
    auto_install: bool = True,
) -> bool:
    """检查桌面端环境（Node.js / npm / packages/desktop/node_modules）。"""
    if not (desktop_dir / "package.json").exists():
        print(f"❌ 未找到桌面端工程: {desktop_dir / 'package.json'}")
        return False

    node_bin = _find_node_tool("node")
    npm_bin = _find_node_tool("npm")
    if not node_bin:
        print("❌ 未检测到 Node.js（node 命令不可用），请先安装 Node.js 26+")
        return False
    if not npm_bin:
        print("❌ 未检测到 npm（npm 命令不可用），请检查 Node.js 安装")
        return False

    node_version_raw = ""
    try:
        ver_res = subprocess.run(
            [node_bin, "-v"],
            capture_output=True,
            text=True,
            timeout=5,
        )
        if ver_res.returncode == 0:
            node_version_raw = (ver_res.stdout or "").strip()
    except Exception:
        pass

    print(f"✅ Node.js 可用: {node_bin}" + (f" ({node_version_raw})" if node_version_raw else ""))
    m_ver = re.match(r"^v?(\d+)", node_version_raw)
    if m_ver and int(m_ver.group(1)) < 26:
        print(
            f"⚠️ 当前 Node.js 版本为 {node_version_raw}，桌面端推荐 Node.js 26+（见 packages/desktop/package.json）；"
            "若后续安装或编译报错请升级 Node.js。"
        )
    print(f"✅ npm 可用: {npm_bin}")

    node_modules = desktop_dir / "node_modules"
    if node_modules.exists():
        print(f"✅ 前端依赖已就绪: {node_modules}")
        return True

    print(f"⚠️ 未检测到前端依赖目录: {node_modules}")
    if not auto_install:
        print("   [dry-run] 实际启动时将在 packages/desktop 自动安装前端依赖")
        return True

    pnpm_bin = _find_node_tool("pnpm")
    if (desktop_dir / "pnpm-lock.yaml").exists() and pnpm_bin:
        install_cmd = [pnpm_bin, "install"]
    else:
        install_cmd = [npm_bin, "install"]

    print(f"📦 正在 packages/desktop 安装前端依赖 ({' '.join(install_cmd)})...")
    result = subprocess.run(install_cmd, cwd=desktop_dir)
    if result.returncode != 0:
        print("❌ 前端依赖安装失败，请手动在 packages/desktop 目录排查")
        return False
    print("✅ 前端依赖安装完成")
    return True


def resolve_desktop_bin(desktop_dir: Path, tool_name: str) -> list[str]:
    """解析 packages/desktop/node_modules/.bin 下的本地工具命令，缺省回退 npx。"""
    bin_dir = desktop_dir / "node_modules" / ".bin"
    if os.name == "nt":
        local_cmd = bin_dir / f"{tool_name}.cmd"
        if local_cmd.exists():
            return [str(local_cmd)]
        local_exe = bin_dir / f"{tool_name}.exe"
        if local_exe.exists():
            return [str(local_exe)]
        npx_bin = _find_node_tool("npx") or "npx"
        return [npx_bin, tool_name]

    local_bin = bin_dir / tool_name
    if local_bin.exists():
        return [str(local_bin)]
    npx_bin = _find_node_tool("npx") or "npx"
    return [npx_bin, tool_name]


def build_launch_plan(
    mode: LaunchMode,
    *,
    host: str | None = None,
    port: int,
    vite_port: int,
    reload_enabled: bool,
    db_resolution: DatabaseResolution | None = None,
    desktop_dir: Path = DESKTOP_DIR,
    port_fallback_reason: str | None = None,
    env_values: dict[str, str] | None = None,
) -> list[ProcessSpec]:
    """按启动模式构建将要拉起的子进程编排清单，并在构建前强制校验监听地址与鉴权安全性。"""
    resolved_db_mode, resolved_auth_enabled, _ = _resolve_effective_runtime_auth(
        db_resolution=db_resolution,
        env_values=env_values,
    )
    resolved_host = resolve_and_validate_bind_host(
        cli_host=host,
        db_resolution=db_resolution,
        env_values=env_values,
    )
    probe_url_host = _resolve_probe_url_host(resolved_host)

    specs: list[ProcessSpec] = []

    if mode.start_backend:
        backend_cmd = [
            sys.executable,
            "-m",
            "uvicorn",
            "services.main:app",
            "--host",
            resolved_host,
            "--port",
            str(port),
        ]
        if reload_enabled:
            backend_cmd.append("--reload")

        backend_env: dict[str, str] = {}
        if db_resolution and db_resolution.env_overrides:
            backend_env.update(db_resolution.env_overrides)
        backend_env.setdefault("BMP_DB_TYPE", resolved_db_mode)
        backend_env.setdefault("BMP_AUTH_ENABLED", resolved_auth_enabled)
        backend_env.update(
            {
                "BMP_HOST": resolved_host,
                "BMP_PORT": str(port),
                "PYTHONUTF8": "1",
                "PYTHONIOENCODING": "utf-8",
            }
        )
        specs.append(
            ProcessSpec(
                name="backend",
                label="FastAPI 后端服务",
                cmd=backend_cmd,
                cwd=BASE_DIR,
                env_overrides=backend_env,
            )
        )

    if mode.start_vite:
        vite_cmd = resolve_desktop_bin(desktop_dir, "vite") + [
            "--host",
            resolved_host,
            "--port",
            str(vite_port),
            "--strictPort",
        ]
        specs.append(
            ProcessSpec(
                name="vite",
                label="Vite 前端开发服",
                cmd=vite_cmd,
                cwd=desktop_dir,
                env_overrides={
                    "BMP_API_PROXY_TARGET": f"http://{probe_url_host}:{port}",
                },
            )
        )

    if mode.start_electron:
        electron_cmd = resolve_desktop_bin(desktop_dir, "electron") + ["."]
        electron_env: dict[str, str] = {
            "BMP_NO_AUTO_BACKEND": "1",
            "BMP_EXTERNAL_BACKEND_PORT": str(port),
            "BMP_VITE_PORT": str(vite_port),
        }
        if port_fallback_reason:
            electron_env["BMP_PORT_FALLBACK_REASON"] = port_fallback_reason
        specs.append(
            ProcessSpec(
                name="electron",
                label="Electron 桌面客户端",
                cmd=electron_cmd,
                cwd=desktop_dir,
                env_overrides=electron_env,
                env_unset=("ELECTRON_RUN_AS_NODE",),
            )
        )

    return specs


def build_subprocess_env(
    spec: ProcessSpec,
    base_env: dict[str, str] | None = None,
) -> dict[str, str]:
    """基于父进程环境与 ProcessSpec 构造子进程环境变量字典。"""
    env = dict(os.environ if base_env is None else base_env)
    for key in spec.env_unset:
        env.pop(key, None)
    env.update(spec.env_overrides)
    return env


def format_command(cmd: list[str]) -> str:
    """将命令参数列表格式化为适合日志展示的字符串。"""
    if os.name == "nt":
        return subprocess.list2cmdline(cmd)
    return shlex.join(cmd)


def print_dry_run_plan(
    mode: LaunchMode,
    specs: list[ProcessSpec],
    db_resolution: DatabaseResolution | None,
) -> None:
    """打印 --dry-run 执行计划（命令与关键环境变量）。"""
    print("\n" + "=" * 60)
    print("  [DRY-RUN] 将要拉起的进程与关键环境变量")
    print("=" * 60)
    print(f"启动模式: {mode.name}")
    if db_resolution is not None:
        print(f"数据库模式: {db_resolution.db_mode}")

    for idx, spec in enumerate(specs, start=1):
        print(f"\n[{idx}] {spec.label} ({spec.name})")
        print(f"    cwd: {spec.cwd}")
        print(f"    cmd: {format_command(spec.cmd)}")
        if spec.env_overrides:
            print("    env:")
            for key, val in spec.env_overrides.items():
                shown = '""' if val == "" else val
                print(f"      {key}={shown}")
        if spec.env_unset:
            print(f"    unset: {', '.join(spec.env_unset)}")

    print("\n" + "=" * 60)
    print("✅ Dry-run 校验完成（未实际启动子进程）")


def _probe_http(
    url: str,
    *,
    timeout: float = 1.5,
) -> tuple[bool, int | None, bytes, str | None]:
    """使用无代理直连方式探测本机 HTTP 端点（避免系统代理劫持 127.0.0.1）。"""
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    req = urllib.request.Request(url, headers={"Accept": "application/json, text/html, */*"})
    try:
        with opener.open(req, timeout=timeout) as resp:
            status = getattr(resp, "status", resp.getcode())
            body = resp.read()
            return (200 <= int(status) < 300), int(status), body, None
    except urllib.error.HTTPError as e:
        try:
            body = e.read()
        except Exception:
            body = b""
        return False, int(e.code), body, f"HTTP {e.code}"
    except Exception as e:
        return False, None, b"", str(e)


def _is_tcp_port_reachable(port: int, *, timeout: float = 0.25) -> bool:
    """探测本机 127.0.0.1 / ::1 指定端口是否已有监听进程（兼容 Windows Docker IPv4/IPv6 端口转发）。"""
    for family, host in ((socket.AF_INET, "127.0.0.1"), (socket.AF_INET6, "::1")):
        sock: socket.socket | None = None
        try:
            sock = socket.socket(family, socket.SOCK_STREAM)
            sock.settimeout(timeout)
            if sock.connect_ex((host, port)) == 0:
                return True
        except OSError:
            continue
        finally:
            if sock is not None:
                try:
                    sock.close()
                except OSError:
                    pass
    return False


def _is_port_bindable(port: int, host: str = DEFAULT_BIND_HOST) -> bool:
    """检查本机 host:port 是否可独占绑定（兼容 IPv4 与 IPv6）。"""
    normalized = _fallback_normalize_bind_host(host) or DEFAULT_BIND_HOST
    family = socket.AF_INET6 if ":" in normalized else socket.AF_INET
    sock: socket.socket | None = None
    try:
        sock = socket.socket(family, socket.SOCK_STREAM)
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            try:
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            except OSError:
                pass
        sock.bind((normalized, port))
        return True
    except OSError:
        return False
    finally:
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass


def is_port_available(port: int, host: str = DEFAULT_BIND_HOST) -> bool:
    """判断本机指定端口是否完全空闲（先做环回连接探测，再做独占绑定校验）。"""
    if port < 1 or port > 65535:
        return False
    if _is_tcp_port_reachable(port):
        return False
    if not _is_port_bindable(port, "127.0.0.1"):
        return False
    normalized = _fallback_normalize_bind_host(host) or DEFAULT_BIND_HOST
    if normalized == "0.0.0.0":
        if not _is_port_bindable(port, "0.0.0.0"):
            return False
    elif normalized in ("::", "::1"):
        if not _is_port_bindable(port, normalized):
            return False
    elif not _fallback_is_loopback_host(normalized):
        if not _is_port_bindable(port, normalized):
            return False
    return True


def find_free_port(start_port: int, *, host: str = DEFAULT_BIND_HOST, max_offsets: int = 50) -> int:
    """从 start_port 起按序查找可用空闲端口，范围内均被占用时回退系统随机端口。"""
    base = start_port if 1024 <= start_port <= 65535 else 8001
    for offset in range(max_offsets):
        candidate = base + offset
        if candidate > 65535:
            break
        if is_port_available(candidate, host=host):
            return candidate
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def resolve_backend_port(
    requested_port: int,
    *,
    host: str = DEFAULT_BIND_HOST,
    db_mode: str = "sqlite",
) -> tuple[int, str | None]:
    """检测目标后端端口是否被占用（例如本机 Docker PostgreSQL 占用了 8000）；若占用则自动顺延至空闲端口。"""
    if is_port_available(requested_port, host=host):
        return requested_port, None

    occupant = "其他程序"
    ok, _status, body, _err = _probe_http(f"http://127.0.0.1:{requested_port}/api/health", timeout=0.8)
    if ok:
        try:
            payload = json.loads(body.decode("utf-8", errors="replace"))
        except Exception:
            payload = {}
        if isinstance(payload, dict):
            raw_db = str(payload.get("db_type") or "").strip().lower()
            if raw_db in ("postgresql", "postgres"):
                occupant = "PostgreSQL 团队服务端（如本机 Docker）"
            elif payload.get("auth_required") is True:
                occupant = "开启账号鉴权的服务端"
            elif payload.get("app") == "BidMaster Pro":
                occupant = "另一个 BidMaster Pro 后端实例"

    fallback_port = find_free_port(requested_port + 1, host=host)
    mode_label = "SQLite 本地单机" if db_mode == "sqlite" else db_mode
    reason = (
        f"检测到本机 {requested_port} 端口已被 {occupant} 占用，"
        f"当前 {mode_label} 服务已自动切换至 {fallback_port} 端口运行"
    )
    return fallback_port, reason


def wait_for_backend_ready(
    port: int,
    proc: subprocess.Popen,
    *,
    host: str = DEFAULT_BIND_HOST,
    expected_db_type: str | None = None,
    timeout: float = BACKEND_READY_TIMEOUT,
    poll_interval: float = POLL_INTERVAL,
) -> dict | None:
    """轮询后端 /api/health 等待服务就绪。"""
    probe_host = _resolve_probe_url_host(host)
    health_url = f"http://{probe_host}:{port}/api/health"
    deadline = time.monotonic() + timeout
    print(f"⏳ 等待后端服务就绪 ({health_url})...")

    while time.monotonic() < deadline:
        if proc.poll() is not None:
            print(f"❌ FastAPI 后端进程已提前退出 (exit_code={proc.returncode})")
            return None

        ok, _status, body, _err = _probe_http(health_url, timeout=1.5)
        if ok:
            data: dict = {}
            try:
                parsed = json.loads(body.decode("utf-8", errors="replace"))
                if isinstance(parsed, dict):
                    data = parsed
            except Exception:
                pass
            db_type = str(data.get("db_type") or "unknown")
            if expected_db_type and db_type.lower() != expected_db_type.lower():
                print(
                    f"❌ 端口 {port} 响应的数据库类型为 {db_type}（期望 {expected_db_type}），"
                    "可能存在端口冲突，已中止复用外部服务"
                )
                return None
            db_ready = data.get("db_ready")
            if db_ready is False:
                print(f"⚠️ 后端服务已响应，但数据库未就绪 (db_type={db_type}, status={data.get('status')})")
            else:
                print(f"✅ 后端服务已就绪 (db_type={db_type})")
            return data

        time.sleep(poll_interval)

    print(f"❌ 后端服务启动超时（{int(timeout)} 秒内未响应 {health_url}）")
    return None


def wait_for_vite_ready(
    vite_port: int,
    proc: subprocess.Popen,
    *,
    host: str = DEFAULT_BIND_HOST,
    timeout: float = VITE_READY_TIMEOUT,
    poll_interval: float = POLL_INTERVAL,
) -> bool:
    """轮询 Vite 开发服务器地址等待就绪。"""
    probe_host = _resolve_probe_url_host(host)
    vite_url = f"http://{probe_host}:{vite_port}"
    deadline = time.monotonic() + timeout
    print(f"⏳ 等待 Vite 前端开发服就绪 ({vite_url})...")

    while time.monotonic() < deadline:
        if proc.poll() is not None:
            print(f"❌ Vite 开发服务器已提前退出 (exit_code={proc.returncode})")
            return False

        ok, status, _body, _err = _probe_http(vite_url, timeout=1.5)
        if ok or (status is not None and 200 <= status < 500):
            print(f"✅ Vite 前端开发服已就绪 ({vite_url})")
            return True

        time.sleep(poll_interval)

    print(f"❌ Vite 开发服务器启动超时（{int(timeout)} 秒内未响应 {vite_url}）")
    return False


def terminate_process_tree(
    proc: subprocess.Popen | None,
    *,
    name: str = "",
    timeout: float = 5.0,
) -> None:
    """可靠终止单个子进程及其派生的整棵进程树（零残留）。"""
    if proc is None:
        return
    if proc.poll() is not None:
        return

    pid = getattr(proc, "pid", None)
    if not pid:
        return

    label = name or f"pid={pid}"
    if os.name == "nt":
        try:
            subprocess.run(
                ["taskkill", "/pid", str(pid), "/T", "/F"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=False,
                timeout=timeout,
            )
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
        try:
            proc.wait(timeout=timeout)
        except Exception:
            pass
        return

    # POSIX: 优先按进程组发送 SIGTERM，超时后 SIGKILL
    try:
        os.killpg(os.getpgid(pid), signal.SIGTERM)
    except Exception:
        try:
            proc.terminate()
        except Exception:
            pass

    try:
        proc.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(os.getpgid(pid), signal.SIGKILL)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
        try:
            proc.wait(timeout=2.0)
        except Exception:
            pass
    except Exception:
        pass
    _ = label


def terminate_processes(
    processes: list[tuple[str, subprocess.Popen]],
    *,
    timeout: float = 5.0,
) -> None:
    """按启动逆序（Electron -> Vite -> FastAPI）清理全部托管子进程树。"""
    for name, proc in reversed(processes):
        if proc.poll() is None:
            print(f"🧹 正在停止 {name} (pid={proc.pid})...")
        terminate_process_tree(proc, name=name, timeout=timeout)


def _spawn_process(spec: ProcessSpec) -> subprocess.Popen:
    """按 ProcessSpec 启动子进程。"""
    env = build_subprocess_env(spec)
    kwargs: dict = {
        "cwd": spec.cwd,
        "env": env,
    }
    if os.name != "nt":
        kwargs["start_new_session"] = True
    return subprocess.Popen(spec.cmd, **kwargs)


def start_server(
    host: str | None,
    port: int,
    reload_enabled: bool,
    db_override: str | None = None,
) -> None:
    """兼容旧接口：仅启动 FastAPI 后端服务。"""
    env_values = load_env_file_values(get_env_file_path())
    db_resolution = None
    if db_override:
        auth_enabled = get_config_value("BMP_AUTH_ENABLED", env_values, "auto")
        overrides = {
            "BMP_DB_TYPE": db_override,
            "BMP_AUTH_ENABLED": auth_enabled,
        }
        if db_override == "sqlite":
            overrides["BMP_DATABASE_URL"] = ""
        db_resolution = DatabaseResolution(db_mode=db_override, env_overrides=overrides)
    mode = LaunchMode("backend-only", True, False, False)
    resolved_host = resolve_and_validate_bind_host(
        cli_host=host,
        db_resolution=db_resolution,
        env_values=env_values,
    )
    specs = build_launch_plan(
        mode,
        host=resolved_host,
        port=port,
        vite_port=5173,
        reload_enabled=reload_enabled,
        db_resolution=db_resolution,
        env_values=env_values,
    )
    launch_stack(mode, specs, host=resolved_host, port=port, vite_port=5173)


def launch_stack(
    mode: LaunchMode,
    specs: list[ProcessSpec],
    *,
    host: str,
    port: int,
    vite_port: int,
    expected_db_type: str | None = None,
) -> int:
    """按编排顺序拉起全栈/指定子进程，并在窗口关闭或 Ctrl+C 时联动清理进程树。"""
    display_host = _format_display_host(host)
    spec_map = {spec.name: spec for spec in specs}
    started: list[tuple[str, subprocess.Popen]] = []
    procs: dict[str, subprocess.Popen] = {}
    cleaned = False

    def cleanup() -> None:
        nonlocal cleaned
        if cleaned:
            return
        cleaned = True
        if started:
            terminate_processes(started)
            started.clear()

    atexit.register(cleanup)

    prev_handlers: list[tuple[int, object]] = []

    def _handle_termination_signal(_signum, _frame):
        raise KeyboardInterrupt

    for sig_name in ("SIGTERM", "SIGHUP"):
        sig = getattr(signal, sig_name, None)
        if sig is None:
            continue
        try:
            prev_handler = signal.signal(sig, _handle_termination_signal)
            prev_handlers.append((sig, prev_handler))
        except Exception:
            pass

    exit_code = 0
    try:
        # 1. 启动后端
        if "backend" in spec_map:
            backend_spec = spec_map["backend"]
            print(f"\n🚀 启动 {backend_spec.label} ({host}:{port})...")
            backend_proc = _spawn_process(backend_spec)
            started.append((backend_spec.label, backend_proc))
            procs["backend"] = backend_proc

            if mode.start_vite or mode.start_electron:
                health = wait_for_backend_ready(
                    port,
                    backend_proc,
                    host=host,
                    expected_db_type=expected_db_type,
                )
                if health is None:
                    exit_code = 1
                    return exit_code
            else:
                print("=" * 56)
                print(f"后端地址: http://{display_host}:{port}")
                print(f"API 文档: http://{display_host}:{port}/docs")
                print(f"健康检查: http://{display_host}:{port}/api/health")
                print("=" * 56)
                print("\n按 Ctrl+C 停止服务\n")

        # 2. 启动 Vite 前端开发服
        if "vite" in spec_map:
            vite_spec = spec_map["vite"]
            print(f"\n🚀 启动 {vite_spec.label} ({host}:{vite_port})...")
            vite_proc = _spawn_process(vite_spec)
            started.append((vite_spec.label, vite_proc))
            procs["vite"] = vite_proc

            if not wait_for_vite_ready(vite_port, vite_proc, host=host):
                exit_code = 1
                return exit_code

        # 3. 启动 Electron 桌面客户端
        if "electron" in spec_map:
            electron_spec = spec_map["electron"]
            print(f"\n🚀 启动 {electron_spec.label}...")
            electron_proc = _spawn_process(electron_spec)
            started.append((electron_spec.label, electron_proc))
            procs["electron"] = electron_proc

        # 打印就绪汇总信息
        if mode.name != "backend-only":
            print("\n" + "=" * 56)
            print("  BidMaster Pro 开发端全栈服务已全部就绪")
            print("=" * 56)
            if "backend" in procs:
                print(f"  后端服务: http://{display_host}:{port}")
                print(f"  API 文档: http://{display_host}:{port}/docs")
                print(f"  健康检查: http://{display_host}:{port}/api/health")
            else:
                print(f"  目标后端: http://127.0.0.1:{port}/api")
            if "vite" in procs:
                print(f"  前端开发: http://{display_host}:{vite_port}")
            if "electron" in procs:
                print("  桌面端:   Electron 窗口已启动（已注入 BMP_NO_AUTO_BACKEND=1）")
                print("=" * 56)
                if sys.platform == "darwin":
                    print("\n退出桌面客户端（Cmd+Q）或按 Ctrl+C 将自动停止全部服务\n")
                else:
                    print("\n关闭桌面客户端窗口或按 Ctrl+C 将自动停止全部服务\n")
            else:
                print("=" * 56)
                print("\n按 Ctrl+C 停止全部服务\n")

        # 4. 持续监控子进程状态，任一关键进程退出时联动收尾
        while True:
            if "electron" in procs:
                rc = procs["electron"].poll()
                if rc is not None:
                    print(f"\n🪟 桌面客户端已关闭 (exit_code={rc})，正在自动停止其余服务...")
                    exit_code = 0
                    break

            if "vite" in procs:
                rc = procs["vite"].poll()
                if rc is not None:
                    print(f"\n❌ Vite 前端开发服意外退出 (exit_code={rc})，正在停止其余服务...")
                    exit_code = rc if rc != 0 else 1
                    break

            if "backend" in procs:
                rc = procs["backend"].poll()
                if rc is not None:
                    if mode.name == "backend-only":
                        print(f"\n🛑 后端服务已退出 (exit_code={rc})")
                        exit_code = rc
                    else:
                        print(f"\n❌ FastAPI 后端服务意外退出 (exit_code={rc})，正在停止其余服务...")
                        exit_code = rc if rc != 0 else 1
                    break

            time.sleep(POLL_INTERVAL)

    except KeyboardInterrupt:
        print("\n🛑 收到中断信号，正在停止全部服务...")
        exit_code = 0
    finally:
        cleanup()
        atexit.unregister(cleanup)
        for sig, prev_handler in prev_handlers:
            try:
                signal.signal(sig, prev_handler)
            except Exception:
                pass
        print("✅ 全部服务已停止，无残留进程")

    return exit_code


def main(argv: list[str] | None = None) -> int:
    _configure_stdio()
    args = build_parser().parse_args(argv)
    mode = resolve_launch_mode(args)

    print("=" * 56)
    print("  BidMaster Pro 开发端全栈启动检查")
    print(f"  运行模式: {mode.name}")
    print("=" * 56)
    print()

    if not check_python_version():
        sys.exit(1)

    db_resolution: DatabaseResolution | None = None
    env_values: dict[str, str] = {}
    resolved_host = DEFAULT_BIND_HOST

    if mode.start_backend:
        print()
        env_path = get_env_file_path()
        if not check_env_file(env_path, create_if_missing=not args.dry_run):
            sys.exit(1)
        env_values = load_env_file_values(env_path)

        target_db_mode = resolve_db_mode(args.db)

        try:
            resolved_host = resolve_and_validate_bind_host(
                cli_host=args.host,
                db_mode=target_db_mode,
                env_values=env_values,
            )
        except ValueError as exc:
            print(f"❌ {exc}", file=sys.stderr)
            sys.exit(1)

        effective_db_mode, effective_auth_enabled, _ = _resolve_effective_runtime_auth(
            db_mode=target_db_mode,
            env_values=env_values,
        )
        auth_label = (
            "已开启"
            if _fallback_is_auth_required(effective_db_mode, effective_auth_enabled)
            else "免登录（仅本机回环）"
        )
        print(f"✅ 监听地址: {resolved_host}（鉴权模式: {auth_label}）")

        print()
        if not check_dependencies(target_db_mode):
            if args.dry_run:
                print("⚠️ [dry-run] 检测到缺少 Python 依赖（实际启动时将提示安装）")
            else:
                if args.yes:
                    should_install = True
                else:
                    print("\n是否安装缺失的依赖? (y/n): ", end="")
                    should_install = input().strip().lower() == "y"
                if should_install:
                    if not install_dependencies():
                        print("❌ 依赖安装失败")
                        sys.exit(1)
                else:
                    sys.exit(1)

        print()
        db_resolution = resolve_database_runtime(
            args.db,
            env_values,
        )

        print()
        if db_resolution.db_mode == "sqlite":
            effective_env = dict(env_values)
            effective_env.update(db_resolution.env_overrides)
            prepare_sqlite(effective_env, create_dir=not args.dry_run)
        elif db_resolution.db_mode == "postgresql":
            if not db_resolution.pg_ready and not args.dry_run:
                sys.exit(1)
    else:
        try:
            resolved_host = resolve_and_validate_bind_host(
                cli_host=args.host,
                db_mode=resolve_db_mode(args.db),
                env_values=env_values,
            )
        except ValueError as exc:
            print(f"❌ {exc}", file=sys.stderr)
            sys.exit(1)

    if mode.start_vite or mode.start_electron:
        print()
        desktop_ok = check_desktop_environment(
            DESKTOP_DIR,
            auto_install=not args.dry_run,
        )
        if not desktop_ok and not args.dry_run:
            sys.exit(1)

    actual_port = args.port
    port_fallback_reason: str | None = None
    if mode.start_backend and not args.dry_run:
        actual_port, port_fallback_reason = resolve_backend_port(
            args.port,
            host=resolved_host,
            db_mode=db_resolution.db_mode if db_resolution else "sqlite",
        )
        if port_fallback_reason:
            print(f"\n⚠️ {port_fallback_reason}")

    try:
        specs = build_launch_plan(
            mode,
            host=resolved_host,
            port=actual_port,
            vite_port=args.vite_port,
            reload_enabled=not args.no_reload,
            db_resolution=db_resolution,
            desktop_dir=DESKTOP_DIR,
            port_fallback_reason=port_fallback_reason,
            env_values=env_values,
        )
    except ValueError as exc:
        print(f"❌ {exc}", file=sys.stderr)
        sys.exit(1)

    if args.dry_run:
        print_dry_run_plan(mode, specs, db_resolution)
        return 0

    print()
    print("=" * 56)
    print("  环境检查完成，开始拉起服务")
    print("=" * 56)

    exit_code = launch_stack(
        mode,
        specs,
        host=resolved_host,
        port=actual_port,
        vite_port=args.vite_port,
        expected_db_type=db_resolution.db_mode if db_resolution else None,
    )
    if exit_code != 0:
        sys.exit(exit_code)
    return 0


if __name__ == "__main__":
    main()
