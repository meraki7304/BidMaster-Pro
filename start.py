#!/usr/bin/env python3
"""
BidMaster Pro 开发端全栈启动脚本
默认一次编排拉起：FastAPI 服务端后台 + Vite 前端开发服 + Electron 桌面客户端。
默认直接使用本地 SQLite 单机模式（./data/bidmaster.db），零外部数据库探测、无需修改 .env；
同时支持 --db auto（按环境变量/.env 自动识别并在 PostgreSQL 不可达时回退 SQLite）
及 --db postgresql / --db mysql 服务端模式，并支持纯后端 / 纯 Web / 纯客户端模式。
"""

from __future__ import annotations

import argparse
import asyncio
import atexit
import importlib.util
import json
import os
import re
import shlex
import shutil
import signal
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
DEFAULT_SQLITE_PATH = "./data/bidmaster.db"
DEFAULT_PG_URL = "postgresql+asyncpg://postgres:postgres@localhost:5432/bidmaster"
DEFAULT_REDIS_URL = "redis://localhost:6379/0"
BACKEND_READY_TIMEOUT = 25.0
VITE_READY_TIMEOUT = 30.0
POLL_INTERVAL = 0.5


@dataclass(frozen=True)
class LaunchMode:
    name: str  # "fullstack" | "backend-only" | "web-only" | "client-only"
    start_backend: bool
    start_vite: bool
    start_electron: bool


@dataclass
class DatabaseResolution:
    db_mode: str  # "sqlite" | "postgresql" | "mysql"
    env_overrides: dict[str, str] = field(default_factory=dict)
    fallback_triggered: bool = False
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
        help="启动 FastAPI 后端 + Vite Web 开发服（不拉起 Electron 窗口）",
    )
    mode_group.add_argument(
        "--client-only",
        action="store_true",
        help="仅启动 Vite + Electron 桌面客户端（连接已有后端）",
    )

    parser.add_argument(
        "--db",
        choices=["sqlite", "auto", "postgresql", "mysql"],
        default="sqlite",
        help=(
            "数据库模式（默认 sqlite：直接使用本地 ./data/bidmaster.db，不探测 PostgreSQL；"
            "可选 auto 按环境变量/.env 自动识别并在 PG 不可达时回退，或显式指定 postgresql / mysql）"
        ),
    )
    parser.add_argument(
        "--no-sqlite-fallback",
        action="store_true",
        help="禁用 --db auto 下 PostgreSQL 不可达时自动回退本地 SQLite",
    )
    parser.add_argument(
        "--host",
        default="0.0.0.0",
        help="后端服务监听地址（默认 0.0.0.0）",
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
        help="供 start.bat 使用：退出时不暂停等待按键",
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
    if getattr(args, "client_only", False):
        return LaunchMode(
            name="client-only",
            start_backend=False,
            start_vite=True,
            start_electron=True,
        )
    return LaunchMode(
        name="fullstack",
        start_backend=True,
        start_vite=True,
        start_electron=True,
    )


def check_python_version() -> bool:
    """检查 Python 版本"""
    version = sys.version_info
    if version.major < 3 or (version.major == 3 and version.minor < 11):
        print(f"❌ Python 版本过低: {version.major}.{version.minor}")
        print("   需要 Python 3.11+")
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
    """检查 .env 文件；默认路径缺失时从 .env.example 自动创建"""
    if not env_path.exists():
        print(f"⚠️ 环境配置文件不存在: {env_path}")
        if env_path == BASE_DIR / ".env":
            example_path = BASE_DIR / ".env.example"
            if example_path.exists():
                if not create_if_missing:
                    print("   [dry-run] 实际启动时将从 .env.example 创建 .env")
                    return True
                print("   正在从 .env.example 创建 .env...")
                shutil.copy(example_path, env_path)
                print("✅ 已创建 .env 文件（默认启用 SQLite 单机模式），请按需填写 API Key")
                return True
            print("❌ .env.example 也不存在")
        return False
    print(f"✅ 环境配置文件存在: {env_path.name}")
    return True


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


def resolve_db_mode(cli_db: str, env_values: dict[str, str]) -> str:
    """解析初始目标数据库模式。

    - 默认或显式指定 --db sqlite / postgresql / mysql 时直接返回对应模式；
    - --db auto 按 进程环境变量 > .env 自动推断，未配置任何数据库项时默认 sqlite。
    """
    if cli_db != "auto":
        return cli_db

    raw_type = get_config_value("BMP_DB_TYPE", env_values).lower()
    raw_url = get_config_value("BMP_DATABASE_URL", env_values).lower()

    if raw_type in ("sqlite", "sqlite3"):
        return "sqlite"
    if raw_type == "mysql":
        return "mysql"
    if raw_type in ("postgresql", "postgres"):
        return "postgresql"

    if raw_url.startswith("sqlite"):
        return "sqlite"
    if raw_url.startswith("mysql"):
        return "mysql"
    if raw_url:
        return "postgresql"

    return "sqlite"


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


def resolve_database_runtime(
    cli_db: str,
    env_values: dict[str, str],
    *,
    allow_sqlite_fallback: bool = True,
    pg_checker: Callable[[dict[str, str]], bool] | None = None,
) -> DatabaseResolution:
    """解析运行期实际使用的数据库模式与子进程环境变量覆盖项。

    - 默认 `--db sqlite` 直接走本地 SQLite 单机模式（不探测 PostgreSQL），在不修改用户
      `.env` 的前提下向后端子进程注入 `BMP_DB_TYPE=sqlite`，并在存在非 SQLite 的
      `BMP_DATABASE_URL` 时覆盖注入 `BMP_DATABASE_URL=""`。
    - 当 `--db auto` 且允许自动回退时，按环境变量与 `.env` 识别；若解析为 PostgreSQL
      但连接失败，则向子进程注入 `BMP_DB_TYPE=sqlite` 与 `BMP_DATABASE_URL=""` 回退。
    - 若用户显式传入 `--db postgresql` 或 `--no-sqlite-fallback`，则不回退并如实报错。
    """
    initial_mode = resolve_db_mode(cli_db, env_values)
    sqlite_display = get_config_value("BMP_SQLITE_PATH", env_values, DEFAULT_SQLITE_PATH)

    if initial_mode == "sqlite":
        env_overrides: dict[str, str] = {}
        if cli_db == "sqlite":
            env_overrides["BMP_DB_TYPE"] = "sqlite"
            raw_url = get_config_value("BMP_DATABASE_URL", env_values)
            if raw_url and not raw_url.lower().startswith("sqlite"):
                env_overrides["BMP_DATABASE_URL"] = ""
        return DatabaseResolution(
            db_mode="sqlite",
            env_overrides=env_overrides,
            fallback_triggered=False,
            pg_ready=True,
            sqlite_display_path=sqlite_display,
        )

    if initial_mode == "mysql":
        raw_type = get_config_value("BMP_DB_TYPE", env_values).lower()
        env_overrides = (
            {"BMP_DB_TYPE": "mysql"}
            if (cli_db == "mysql" or raw_type != "mysql")
            else {}
        )
        return DatabaseResolution(
            db_mode="mysql",
            env_overrides=env_overrides,
            fallback_triggered=False,
            pg_ready=True,
            sqlite_display_path=sqlite_display,
        )

    # initial_mode == "postgresql"
    checker = check_and_prepare_postgres if pg_checker is None else pg_checker
    pg_ok = checker(env_values)
    raw_type = get_config_value("BMP_DB_TYPE", env_values).lower()
    if pg_ok:
        env_overrides = (
            {"BMP_DB_TYPE": "postgresql"}
            if (cli_db == "postgresql" or raw_type not in ("postgresql", "postgres"))
            else {}
        )
        return DatabaseResolution(
            db_mode="postgresql",
            env_overrides=env_overrides,
            fallback_triggered=False,
            pg_ready=True,
            sqlite_display_path=sqlite_display,
        )

    if cli_db == "auto" and allow_sqlite_fallback:
        print(
            f"⚠️ PostgreSQL 未就绪，已自动回退至本地 SQLite 单机模式 ({sqlite_display})"
        )
        return DatabaseResolution(
            db_mode="sqlite",
            env_overrides={
                "BMP_DB_TYPE": "sqlite",
                "BMP_DATABASE_URL": "",
            },
            fallback_triggered=True,
            pg_ready=False,
            sqlite_display_path=sqlite_display,
        )

    if cli_db == "postgresql":
        print("❌ 已显式指定 --db postgresql，PostgreSQL 未就绪且不会自动回退至 SQLite")
        print("   请先启动 PostgreSQL（例如 docker compose up -d postgres），或改用 --db auto / --db sqlite")
    else:
        print("❌ PostgreSQL 未就绪，且已指定 --no-sqlite-fallback，不会自动回退至 SQLite")

    env_overrides = {"BMP_DB_TYPE": "postgresql"} if cli_db == "postgresql" else {}
    return DatabaseResolution(
        db_mode="postgresql",
        env_overrides=env_overrides,
        fallback_triggered=False,
        pg_ready=False,
        sqlite_display_path=sqlite_display,
    )


def check_redis_optional(env_values: dict[str, str]) -> bool:
    """可选检查 Redis 连通性，不可用时不阻塞核心服务启动"""
    redis_url = get_config_value("BMP_REDIS_URL", env_values, DEFAULT_REDIS_URL)
    parsed = urlparse(redis_url)
    host = parsed.hostname or "localhost"
    port = parsed.port or 6379
    try:
        import redis

        client = redis.Redis(host=host, port=port, socket_connect_timeout=2)
        client.ping()
        print(f"✅ Redis 连接成功 ({host}:{port})")
        return True
    except Exception as e:
        print(f"ℹ️ Redis 未连接 ({host}:{port}): {e}")
        print("   Redis 仅用于商机定时监控 / Celery 队列，不影响核心 API 启动")
        return False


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
        print("❌ 未检测到 Node.js（node 命令不可用），请先安装 Node.js 18+")
        return False
    if not npm_bin:
        print("❌ 未检测到 npm（npm 命令不可用），请检查 Node.js 安装")
        return False

    print(f"✅ Node.js 可用: {node_bin}")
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
    host: str,
    port: int,
    vite_port: int,
    reload_enabled: bool,
    db_resolution: DatabaseResolution | None = None,
    desktop_dir: Path = DESKTOP_DIR,
) -> list[ProcessSpec]:
    """按启动模式构建将要拉起的子进程编排清单。"""
    specs: list[ProcessSpec] = []

    if mode.start_backend:
        backend_cmd = [
            sys.executable,
            "-m",
            "uvicorn",
            "services.main:app",
            "--host",
            host,
            "--port",
            str(port),
        ]
        if reload_enabled:
            backend_cmd.append("--reload")

        backend_env: dict[str, str] = {}
        if db_resolution and db_resolution.env_overrides:
            backend_env.update(db_resolution.env_overrides)
        backend_env.update(
            {
                "BMP_HOST": host,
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
                env_overrides={},
            )
        )

    if mode.start_electron:
        electron_cmd = resolve_desktop_bin(desktop_dir, "electron") + ["."]
        specs.append(
            ProcessSpec(
                name="electron",
                label="Electron 桌面客户端",
                cmd=electron_cmd,
                cwd=desktop_dir,
                env_overrides={
                    "BMP_API_URL": f"http://127.0.0.1:{port}/api",
                    "BMP_NO_AUTO_BACKEND": "1",
                },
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
        fallback_note = " (由 PostgreSQL 自动回退)" if db_resolution.fallback_triggered else ""
        print(f"数据库模式: {db_resolution.db_mode}{fallback_note}")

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


def wait_for_backend_ready(
    port: int,
    proc: subprocess.Popen,
    *,
    timeout: float = BACKEND_READY_TIMEOUT,
    poll_interval: float = POLL_INTERVAL,
) -> dict | None:
    """轮询 http://127.0.0.1:<port>/api/health 等待后端就绪。"""
    health_url = f"http://127.0.0.1:{port}/api/health"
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
            db_type = data.get("db_type", "unknown")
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
    timeout: float = VITE_READY_TIMEOUT,
    poll_interval: float = POLL_INTERVAL,
) -> bool:
    """轮询 http://127.0.0.1:<vite_port> 等待 Vite 开发服务器就绪。"""
    vite_url = f"http://127.0.0.1:{vite_port}"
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
    host: str,
    port: int,
    reload_enabled: bool,
    db_override: str | None = None,
) -> None:
    """兼容旧接口：仅启动 FastAPI 后端服务。"""
    db_resolution = None
    if db_override:
        overrides = {"BMP_DB_TYPE": db_override}
        if db_override == "sqlite":
            overrides["BMP_DATABASE_URL"] = ""
        db_resolution = DatabaseResolution(db_mode=db_override, env_overrides=overrides)
    mode = LaunchMode("backend-only", True, False, False)
    specs = build_launch_plan(
        mode,
        host=host,
        port=port,
        vite_port=5173,
        reload_enabled=reload_enabled,
        db_resolution=db_resolution,
    )
    launch_stack(mode, specs, host=host, port=port, vite_port=5173)


def launch_stack(
    mode: LaunchMode,
    specs: list[ProcessSpec],
    *,
    host: str,
    port: int,
    vite_port: int,
) -> int:
    """按编排顺序拉起全栈/指定子进程，并在窗口关闭或 Ctrl+C 时联动清理进程树。"""
    display_host = "localhost" if host in ("0.0.0.0", "::") else host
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

    prev_sigterm = None
    if hasattr(signal, "SIGTERM"):
        def _handle_sigterm(_signum, _frame):
            raise KeyboardInterrupt

        try:
            prev_sigterm = signal.signal(signal.SIGTERM, _handle_sigterm)
        except Exception:
            prev_sigterm = None

    exit_code = 0
    try:
        # 1. 启动后端
        if "backend" in spec_map:
            backend_spec = spec_map["backend"]
            print(f"\n🚀 启动 {backend_spec.label}...")
            backend_proc = _spawn_process(backend_spec)
            started.append((backend_spec.label, backend_proc))
            procs["backend"] = backend_proc

            if mode.start_vite or mode.start_electron:
                health = wait_for_backend_ready(port, backend_proc)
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
        elif mode.name == "client-only":
            ok, _status, body, _err = _probe_http(f"http://127.0.0.1:{port}/api/health", timeout=1.5)
            if ok:
                db_type = "unknown"
                try:
                    db_type = json.loads(body.decode("utf-8", errors="replace")).get("db_type", "unknown")
                except Exception:
                    pass
                print(f"✅ 检测到已有后端服务运行中 (http://127.0.0.1:{port}/api, db_type={db_type})")
            else:
                print(f"⚠️ 未检测到 http://127.0.0.1:{port}/api/health，客户端仍将尝试连接该地址")

        # 2. 启动 Vite 前端开发服
        if "vite" in spec_map:
            vite_spec = spec_map["vite"]
            print(f"\n🚀 启动 {vite_spec.label} (port={vite_port})...")
            vite_proc = _spawn_process(vite_spec)
            started.append((vite_spec.label, vite_proc))
            procs["vite"] = vite_proc

            if not wait_for_vite_ready(vite_port, vite_proc):
                exit_code = 1
                return exit_code

        # 3. 启动 Electron 桌面客户端
        if "electron" in spec_map:
            if vite_port != 5173:
                print(
                    f"ℹ️ 提示: packages/desktop/main/index.js 开发态默认加载 http://localhost:5173，当前 Vite 端口为 {vite_port}"
                )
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
                print(f"  前端开发: http://localhost:{vite_port}")
            if "electron" in procs:
                print("  桌面端:   Electron 窗口已启动（已注入 BMP_NO_AUTO_BACKEND=1）")
                print("=" * 56)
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
        if prev_sigterm is not None and hasattr(signal, "SIGTERM"):
            try:
                signal.signal(signal.SIGTERM, prev_sigterm)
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

    if mode.start_backend:
        print()
        env_path = get_env_file_path()
        check_env_file(env_path, create_if_missing=not args.dry_run)
        env_values = load_env_file_values(env_path)
        if not env_values and not env_path.exists() and (BASE_DIR / ".env.example").exists():
            env_values = load_env_file_values(BASE_DIR / ".env.example")

        print()
        db_resolution = resolve_database_runtime(
            args.db,
            env_values,
            allow_sqlite_fallback=not args.no_sqlite_fallback,
        )

        print()
        if not check_dependencies(db_resolution.db_mode):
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
        if db_resolution.db_mode == "sqlite":
            effective_env = dict(env_values)
            effective_env.update(db_resolution.env_overrides)
            prepare_sqlite(effective_env, create_dir=not args.dry_run)
        elif db_resolution.db_mode == "postgresql":
            if not db_resolution.pg_ready:
                if not args.dry_run:
                    sys.exit(1)
            else:
                check_redis_optional(env_values)
        elif db_resolution.db_mode == "mysql":
            mysql_host = get_config_value("BMP_MYSQL_HOST", env_values, "localhost")
            mysql_port = get_config_value("BMP_MYSQL_PORT", env_values, "3306")
            mysql_db = get_config_value("BMP_MYSQL_DATABASE", env_values, "bidmaster")
            print(f"🗄️ 数据库模式: MySQL ({mysql_host}:{mysql_port}/{mysql_db})")
            print()
            check_redis_optional(env_values)

    if mode.start_vite or mode.start_electron:
        print()
        desktop_ok = check_desktop_environment(
            DESKTOP_DIR,
            auto_install=not args.dry_run,
        )
        if not desktop_ok and not args.dry_run:
            sys.exit(1)

    specs = build_launch_plan(
        mode,
        host=args.host,
        port=args.port,
        vite_port=args.vite_port,
        reload_enabled=not args.no_reload,
        db_resolution=db_resolution,
        desktop_dir=DESKTOP_DIR,
    )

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
        host=args.host,
        port=args.port,
        vite_port=args.vite_port,
    )
    if exit_code != 0:
        sys.exit(exit_code)
    return 0


if __name__ == "__main__":
    main()
