"""A9 回归测试：源码启动免登录默认仅监听回环地址，禁止免登录对外监听。

覆盖范围：
1. core/settings.py 回环判定、默认回环解析、非回环+免登录拦截与放行规则；
2. start.py 默认参数、--web-only / --backend-only / --dry-run、Vite --host 与环境变量传递；
3. services/main.py lifespan 兜底校验（uvicorn --host / UVICORN_HOST / BMP_HOST / ASGITransport）及 API 401 鉴权；
4. Electron 回环启动与 /api/health 契约、docker-compose.yml 与 docker-compose.1panel.yml 兼容性。
"""

from __future__ import annotations

import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

import httpx
import yaml

import start
from core.settings import (
    DEFAULT_LOOPBACK_HOST,
    Settings,
    extract_cli_bind_host,
    get_settings,
    is_loopback_host,
    normalize_bind_host,
    reset_settings,
)
from services.database import close_db
from services.main import _resolve_runtime_bind_host, app, lifespan
from services.routers import auth as auth_router

REPO_ROOT = Path(__file__).resolve().parents[1]


def _clear_bmp_host_auth_env() -> None:
    for key in (
        "BMP_HOST",
        "BMP_PORT",
        "BMP_DB_TYPE",
        "BMP_AUTH_ENABLED",
        "BMP_DATABASE_URL",
        "BMP_SQLITE_PATH",
        "BMP_DATA_DIR",
        "BMP_ENV_FILE",
        "BMP_ADMIN_EMAIL",
        "BMP_ADMIN_PASSWORD",
        "BMP_ADMIN_NAME",
        "BMP_DEBUG",
        "BMP_DISABLE_NEWS_SCHEDULER",
        "UVICORN_HOST",
    ):
        os.environ.pop(key, None)


def _expand_compose_default(raw_value: object) -> str:
    """解析 docker-compose 环境变量中的 `${VAR:-default}` 默认值表达式。"""
    text = str(raw_value or "").strip()
    match = re.fullmatch(r"\$\{[A-Za-z0-9_]+:-([^}]*)\}", text)
    if match:
        return match.group(1)
    return text


class SettingsNetworkExposureTests(unittest.TestCase):
    def test_is_loopback_host_variants(self) -> None:
        for host in (
            "127.0.0.1",
            "127.0.0.2",
            "127.255.255.254",
            "localhost",
            "LOCALHOST",
            "localhost.",
            "::1",
            "[::1]",
            "0:0:0:0:0:0:0:1",
            "::ffff:127.0.0.1",
            " 127.0.0.1 ",
            " [::1] ",
        ):
            with self.subTest(loopback_host=host):
                self.assertTrue(is_loopback_host(host))

        for host in (
            "0.0.0.0",
            "::",
            "[::]",
            "192.168.1.10",
            "10.0.0.5",
            "172.16.0.1",
            "8.8.8.8",
            "fe80::1",
            "*",
            "",
            None,
            "   ",
            "localhost.evil.com",
            "[127.0.0.1]",
            "[localhost]",
            "::ffff:0.0.0.0",
        ):
            with self.subTest(non_loopback_host=host):
                self.assertFalse(is_loopback_host(host))

    def test_normalize_and_resolve_bind_host(self) -> None:
        self.assertEqual(normalize_bind_host("[::1]"), "::1")
        self.assertEqual(normalize_bind_host("[::]"), "::")
        self.assertEqual(normalize_bind_host(" 127.0.0.1 "), "127.0.0.1")

        default_settings = Settings(_env_file=None, db_type="sqlite", auth_enabled="auto", host="")
        self.assertEqual(default_settings.resolve_bind_host(), DEFAULT_LOOPBACK_HOST)
        self.assertEqual(default_settings.resolve_bind_host(None), "127.0.0.1")
        self.assertEqual(default_settings.resolve_bind_host("   "), "127.0.0.1")
        self.assertEqual(default_settings.resolve_bind_host("[::1]"), "::1")

        env_host_settings = Settings(
            _env_file=None,
            db_type="sqlite",
            auth_enabled="true",
            host="192.168.1.20",
        )
        self.assertEqual(env_host_settings.resolve_bind_host(), "192.168.1.20")
        self.assertEqual(env_host_settings.resolve_bind_host("127.0.0.1"), "127.0.0.1")

    def test_non_loopback_without_auth_rejected_in_settings(self) -> None:
        no_auth_profiles = [
            ("sqlite", "auto"),
            ("sqlite", "false"),
            ("postgresql", "false"),
        ]
        non_loopback_hosts = ("0.0.0.0", "192.168.1.88", "10.0.0.9", "::", "[::]")

        for db_type, auth_enabled in no_auth_profiles:
            for bind_host in non_loopback_hosts:
                with self.subTest(db_type=db_type, auth_enabled=auth_enabled, bind_host=bind_host):
                    cfg = Settings(_env_file=None, db_type=db_type, auth_enabled=auth_enabled, host="")
                    self.assertFalse(cfg.is_auth_required())
                    with self.assertRaises(ValueError) as ctx:
                        cfg.validate_network_exposure(bind_host)
                    msg = str(ctx.exception)
                    self.assertIn("127.0.0.1", msg)
                    self.assertIn("BMP_AUTH_ENABLED=true", msg)

                    # 通过 BMP_HOST 配置非回环地址同样拒绝
                    cfg_via_env = Settings(
                        _env_file=None,
                        db_type=db_type,
                        auth_enabled=auth_enabled,
                        host=bind_host,
                    )
                    with self.assertRaises(ValueError):
                        cfg_via_env.validate_network_exposure()

    def test_loopback_without_auth_allowed_in_settings(self) -> None:
        for db_type, auth_enabled in (("sqlite", "auto"), ("sqlite", "false"), ("postgresql", "false")):
            cfg = Settings(_env_file=None, db_type=db_type, auth_enabled=auth_enabled, host="")
            for host, expected in (
                (None, "127.0.0.1"),
                ("127.0.0.1", "127.0.0.1"),
                ("localhost", "localhost"),
                ("::1", "::1"),
                ("[::1]", "::1"),
            ):
                with self.subTest(db_type=db_type, auth_enabled=auth_enabled, host=host):
                    self.assertEqual(cfg.validate_network_exposure(host), expected)

    def test_non_loopback_with_auth_allowed_in_settings(self) -> None:
        for db_type, auth_enabled in (
            ("sqlite", "true"),
            ("postgresql", "auto"),
            ("postgresql", "true"),
        ):
            cfg = Settings(_env_file=None, db_type=db_type, auth_enabled=auth_enabled, host="")
            self.assertTrue(cfg.is_auth_required())
            for host, expected in (
                ("0.0.0.0", "0.0.0.0"),
                ("192.168.1.50", "192.168.1.50"),
                ("::", "::"),
                ("[::]", "::"),
            ):
                with self.subTest(db_type=db_type, auth_enabled=auth_enabled, host=host):
                    self.assertEqual(cfg.validate_network_exposure(host), expected)

    def test_extract_cli_bind_host(self) -> None:
        self.assertIsNone(extract_cli_bind_host(["services.main:app", "--port", "8000"]))
        self.assertEqual(
            extract_cli_bind_host(["services.main:app", "--host", "0.0.0.0", "--port", "8000"]),
            "0.0.0.0",
        )
        self.assertEqual(
            extract_cli_bind_host(["services.main:app", "--host=192.168.1.25"]),
            "192.168.1.25",
        )
        self.assertEqual(
            extract_cli_bind_host(["--host", "0.0.0.0", "--host", "127.0.0.1"]),
            "127.0.0.1",
        )
        self.assertEqual(extract_cli_bind_host(["--host", ""]), "0.0.0.0")
        self.assertIsNone(extract_cli_bind_host(["--", "--host", "0.0.0.0"]))


class StartScriptNetworkExposureTests(unittest.TestCase):
    def setUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        self._empty_env_file = Path(self._tmp_dir.name) / ".env.empty"
        self._empty_env_file.write_text("", encoding="utf-8")
        _clear_bmp_host_auth_env()
        os.environ["BMP_ENV_FILE"] = str(self._empty_env_file)
        reset_settings()

    def tearDown(self) -> None:
        os.environ.clear()
        os.environ.update(self._orig_env)
        reset_settings()
        self._tmp_dir.cleanup()

    def test_parser_default_host_is_none(self) -> None:
        parser = start.build_parser()
        for argv in ([], ["--web-only"], ["--backend-only"]):
            args = parser.parse_args(argv)
            self.assertIsNone(args.host)
            self.assertEqual(args.db, "sqlite")

    def test_default_modes_bind_loopback_including_vite(self) -> None:
        parser = start.build_parser()
        for argv, expect_vite, expect_electron in (
            ([], True, True),
            (["--web-only"], True, False),
            (["--backend-only"], False, False),
        ):
            with self.subTest(argv=argv):
                args = parser.parse_args(argv)
                mode = start.resolve_launch_mode(args)
                db_res = start.resolve_database_runtime(args.db, {})
                specs = start.build_launch_plan(
                    mode,
                    host=args.host,
                    port=args.port,
                    vite_port=args.vite_port,
                    reload_enabled=not args.no_reload,
                    db_resolution=db_res,
                    env_values={},
                )
                spec_map = {s.name: s for s in specs}

                backend = spec_map["backend"]
                self.assertIn("--host", backend.cmd)
                self.assertEqual(backend.cmd[backend.cmd.index("--host") + 1], "127.0.0.1")
                self.assertEqual(backend.env_overrides["BMP_HOST"], "127.0.0.1")
                self.assertEqual(backend.env_overrides["BMP_DB_TYPE"], "sqlite")
                self.assertEqual(backend.env_overrides["BMP_AUTH_ENABLED"], "auto")

                self.assertEqual("vite" in spec_map, expect_vite)
                self.assertEqual("electron" in spec_map, expect_electron)
                if expect_vite:
                    vite = spec_map["vite"]
                    self.assertIn("--host", vite.cmd)
                    self.assertEqual(vite.cmd[vite.cmd.index("--host") + 1], "127.0.0.1")
                    self.assertEqual(
                        vite.env_overrides["BMP_API_PROXY_TARGET"],
                        f"http://127.0.0.1:{args.port}",
                    )

        # 通过 main --dry-run 端到端验证默认与 --web-only / --backend-only
        for argv in (["--dry-run"], ["--web-only", "--dry-run"], ["--backend-only", "--dry-run"]):
            with self.subTest(dry_run_argv=argv):
                out_buf, err_buf = io.StringIO(), io.StringIO()
                with (
                    patch.object(start, "check_desktop_environment", return_value=True),
                    redirect_stdout(out_buf),
                    redirect_stderr(err_buf),
                ):
                    rc = start.main(argv)
                self.assertEqual(rc, 0, err_buf.getvalue())
                stdout_text = out_buf.getvalue()
                self.assertIn("--host 127.0.0.1", stdout_text)
                self.assertIn("BMP_HOST=127.0.0.1", stdout_text)
                self.assertNotIn("--host 0.0.0.0", stdout_text)

    def test_start_rejects_non_loopback_without_auth(self) -> None:
        mode_backend = start.LaunchMode("backend-only", True, False, False)
        mode_web = start.LaunchMode("web-only", True, True, False)

        # 1) CLI 显式传入非回环 --host + 免登录（SQLite auto / SQLite false / PG false）
        cases = [
            ("sqlite", None, "0.0.0.0"),
            ("sqlite", None, "192.168.1.66"),
            ("sqlite", None, "::"),
            ("sqlite", "false", "0.0.0.0"),
            ("postgresql", "false", "0.0.0.0"),
        ]
        for db_mode, auth_env, bad_host in cases:
            with self.subTest(db_mode=db_mode, auth_env=auth_env, bad_host=bad_host):
                if auth_env is None:
                    os.environ.pop("BMP_AUTH_ENABLED", None)
                else:
                    os.environ["BMP_AUTH_ENABLED"] = auth_env

                db_res = start.DatabaseResolution(
                    db_mode=db_mode,
                    env_overrides={
                        "BMP_DB_TYPE": db_mode,
                        "BMP_AUTH_ENABLED": auth_env or "auto",
                    },
                )
                with self.assertRaises(ValueError) as ctx:
                    start.build_launch_plan(
                        mode_web,
                        host=bad_host,
                        port=8000,
                        vite_port=5173,
                        reload_enabled=False,
                        db_resolution=db_res,
                        env_values={},
                    )
                self.assertIn("127.0.0.1", str(ctx.exception))
                self.assertIn("BMP_AUTH_ENABLED=true", str(ctx.exception))

                # main --dry-run 在计划构建前即立即拦截并返回非零
                out_buf, err_buf = io.StringIO(), io.StringIO()
                with (
                    redirect_stdout(out_buf),
                    redirect_stderr(err_buf),
                    self.assertRaises(SystemExit) as exit_ctx,
                ):
                    start.main(["--backend-only", "--db", db_mode, "--host", bad_host, "--dry-run"])
                self.assertEqual(exit_ctx.exception.code, 1)
                self.assertIn("BMP_AUTH_ENABLED=true", err_buf.getvalue())

        # 2) 未传 --host，但通过环境变量 BMP_HOST 或 .env 配置非回环地址 + 免登录
        os.environ.pop("BMP_AUTH_ENABLED", None)
        os.environ["BMP_HOST"] = "0.0.0.0"
        with self.assertRaises(ValueError):
            start.build_launch_plan(
                mode_backend,
                host=None,
                port=8000,
                vite_port=5173,
                reload_enabled=False,
                db_resolution=start.resolve_database_runtime("sqlite", {}),
                env_values={},
            )

        out_buf, err_buf = io.StringIO(), io.StringIO()
        with (
            redirect_stdout(out_buf),
            redirect_stderr(err_buf),
            self.assertRaises(SystemExit) as exit_ctx,
        ):
            start.main(["--web-only", "--dry-run"])
        self.assertEqual(exit_ctx.exception.code, 1)
        self.assertIn("0.0.0.0", err_buf.getvalue())

        # 通过 .env 文件写入 BMP_HOST=192.168.1.90 也应拦截
        os.environ.pop("BMP_HOST", None)
        custom_env = Path(self._tmp_dir.name) / ".env.lan"
        custom_env.write_text("BMP_HOST=192.168.1.90\n", encoding="utf-8")
        os.environ["BMP_ENV_FILE"] = str(custom_env)
        out_buf, err_buf = io.StringIO(), io.StringIO()
        with (
            redirect_stdout(out_buf),
            redirect_stderr(err_buf),
            self.assertRaises(SystemExit) as exit_ctx,
        ):
            start.main(["--backend-only", "--dry-run"])
        self.assertEqual(exit_ctx.exception.code, 1)
        self.assertIn("192.168.1.90", err_buf.getvalue())

    def test_start_allows_non_loopback_with_auth_and_propagates_env(self) -> None:
        # 1) SQLite + BMP_AUTH_ENABLED=true + --host 0.0.0.0（--web-only）
        os.environ["BMP_AUTH_ENABLED"] = "true"
        mode_web = start.LaunchMode("web-only", True, True, False)
        db_res_sqlite = start.resolve_database_runtime("sqlite", {})
        self.assertEqual(db_res_sqlite.env_overrides["BMP_AUTH_ENABLED"], "true")

        specs_sqlite = start.build_launch_plan(
            mode_web,
            host="0.0.0.0",
            port=8000,
            vite_port=5173,
            reload_enabled=False,
            db_resolution=db_res_sqlite,
            env_values={},
        )
        spec_map = {s.name: s for s in specs_sqlite}
        self.assertEqual(
            spec_map["backend"].cmd[spec_map["backend"].cmd.index("--host") + 1],
            "0.0.0.0",
        )
        self.assertEqual(spec_map["backend"].env_overrides["BMP_HOST"], "0.0.0.0")
        self.assertEqual(spec_map["backend"].env_overrides["BMP_AUTH_ENABLED"], "true")
        self.assertEqual(spec_map["backend"].env_overrides["BMP_DB_TYPE"], "sqlite")
        self.assertEqual(
            spec_map["vite"].cmd[spec_map["vite"].cmd.index("--host") + 1],
            "0.0.0.0",
        )

        out_buf, err_buf = io.StringIO(), io.StringIO()
        with (
            patch.object(start, "check_desktop_environment", return_value=True),
            redirect_stdout(out_buf),
            redirect_stderr(err_buf),
        ):
            rc = start.main(["--web-only", "--host", "0.0.0.0", "--dry-run"])
        self.assertEqual(rc, 0, err_buf.getvalue())
        self.assertIn("BMP_HOST=0.0.0.0", out_buf.getvalue())
        self.assertIn("BMP_AUTH_ENABLED=true", out_buf.getvalue())

        # 2) PostgreSQL 团队模式（默认 BMP_AUTH_ENABLED=auto -> 强鉴权）+ --host 0.0.0.0
        os.environ.pop("BMP_AUTH_ENABLED", None)
        db_res_pg = start.resolve_database_runtime("postgresql", {}, pg_checker=lambda _: True)
        self.assertEqual(db_res_pg.db_mode, "postgresql")
        self.assertEqual(db_res_pg.env_overrides["BMP_DB_TYPE"], "postgresql")
        self.assertEqual(db_res_pg.env_overrides["BMP_AUTH_ENABLED"], "auto")

        specs_pg = start.build_launch_plan(
            start.LaunchMode("backend-only", True, False, False),
            host="0.0.0.0",
            port=8000,
            vite_port=5173,
            reload_enabled=False,
            db_resolution=db_res_pg,
            env_values={},
        )
        self.assertEqual(specs_pg[0].env_overrides["BMP_HOST"], "0.0.0.0")
        self.assertEqual(specs_pg[0].env_overrides["BMP_DB_TYPE"], "postgresql")
        self.assertEqual(specs_pg[0].env_overrides["BMP_AUTH_ENABLED"], "auto")

        out_buf, err_buf = io.StringIO(), io.StringIO()
        with (
            patch.object(start, "check_and_prepare_postgres", return_value=True),
            redirect_stdout(out_buf),
            redirect_stderr(err_buf),
        ):
            rc = start.main(["--backend-only", "--db", "postgresql", "--host", "0.0.0.0", "--dry-run"])
        self.assertEqual(rc, 0, err_buf.getvalue())
        self.assertIn("BMP_DB_TYPE=postgresql", out_buf.getvalue())
        self.assertIn("BMP_HOST=0.0.0.0", out_buf.getvalue())


class MainLifespanAndApiAuthTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        self._empty_env_file = Path(self._tmp_dir.name) / ".env.empty"
        self._empty_env_file.write_text("", encoding="utf-8")
        self._db_path = Path(self._tmp_dir.name) / "a9_test.db"

        _clear_bmp_host_auth_env()
        os.environ["BMP_ENV_FILE"] = str(self._empty_env_file)
        os.environ["BMP_DATA_DIR"] = self._tmp_dir.name
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_SQLITE_PATH"] = str(self._db_path)
        os.environ["BMP_DISABLE_NEWS_SCHEDULER"] = "1"
        os.environ["BMP_DEBUG"] = "false"

        await close_db()
        reset_settings()
        auth_router.reset_login_rate_limits()

    async def asyncTearDown(self) -> None:
        await close_db()
        os.environ.clear()
        os.environ.update(self._orig_env)
        reset_settings()
        auth_router.reset_login_rate_limits()
        self._tmp_dir.cleanup()

    async def test_default_loopback_lifespan_and_no_login_api_available(self) -> None:
        # 模拟进程内 httpx.ASGITransport 测试（无 --host、无 BMP_HOST、SQLite 默认 auto 免登录）
        with patch.object(sys, "argv", ["unittest", "tests/test_audit_a9_host_auth.py"]):
            async with lifespan(app):
                transport = httpx.ASGITransport(app=app)
                async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1:8000") as client:
                    health_resp = await client.get("/api/health")
                    self.assertEqual(health_resp.status_code, 200, health_resp.text)
                    health = health_resp.json()
                    self.assertEqual(health["status"], "ok")
                    self.assertEqual(health["app"], "BidMaster Pro")
                    self.assertEqual(health["db_type"], "sqlite")
                    self.assertFalse(health["auth_required"])

                    # 免登录模式业务 API 直通可用
                    stats_resp = await client.get("/api/stats")
                    self.assertEqual(stats_resp.status_code, 200, stats_resp.text)
                    projects_resp = await client.get("/api/projects/")
                    self.assertEqual(projects_resp.status_code, 200, projects_resp.text)

    async def test_lifespan_rejects_non_loopback_without_auth(self) -> None:
        # 1) 直接通过 uvicorn --host 0.0.0.0 / LAN IP / :: 启动免登录后端
        for bad_host in ("0.0.0.0", "192.168.1.77", "::"):
            for auth_enabled in ("auto", "false"):
                with self.subTest(via="cli_argv", bad_host=bad_host, auth_enabled=auth_enabled):
                    os.environ["BMP_DB_TYPE"] = "sqlite"
                    os.environ["BMP_AUTH_ENABLED"] = auth_enabled
                    os.environ.pop("BMP_HOST", None)
                    os.environ.pop("UVICORN_HOST", None)
                    reset_settings()
                    with patch.object(
                        sys,
                        "argv",
                        ["uvicorn", "services.main:app", "--host", bad_host, "--port", "8000"],
                    ):
                        with self.assertRaises(ValueError) as ctx:
                            async with lifespan(app):
                                pass
                        self.assertIn("127.0.0.1", str(ctx.exception))
                        self.assertIn("BMP_AUTH_ENABLED=true", str(ctx.exception))

        # 2) 通过 BMP_HOST 非回环环境变量启动免登录后端
        for bad_host in ("0.0.0.0", "192.168.1.77", "::"):
            with self.subTest(via="BMP_HOST", bad_host=bad_host):
                os.environ["BMP_DB_TYPE"] = "sqlite"
                os.environ["BMP_AUTH_ENABLED"] = "auto"
                os.environ["BMP_HOST"] = bad_host
                os.environ.pop("UVICORN_HOST", None)
                reset_settings()
                with patch.object(sys, "argv", ["uvicorn", "services.main:app"]):
                    with self.assertRaises(ValueError):
                        async with lifespan(app):
                            pass

        # 3) 通过 UVICORN_HOST=0.0.0.0 或 PostgreSQL 显式关闭鉴权（BMP_AUTH_ENABLED=false）启动
        os.environ.pop("BMP_HOST", None)
        os.environ["BMP_DB_TYPE"] = "postgresql"
        os.environ["BMP_AUTH_ENABLED"] = "false"
        os.environ["UVICORN_HOST"] = "0.0.0.0"
        reset_settings()
        with patch.object(sys, "argv", ["uvicorn", "services.main:app"]):
            with self.assertRaises(ValueError):
                async with lifespan(app):
                    pass

    async def test_explicit_lan_with_sqlite_auth_passes_and_enforces_401(self) -> None:
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_AUTH_ENABLED"] = "true"
        os.environ["BMP_HOST"] = "0.0.0.0"
        os.environ["BMP_ADMIN_EMAIL"] = "admin@a9test.local"
        os.environ["BMP_ADMIN_PASSWORD"] = "StrongPass#2026"
        reset_settings()

        with patch.object(
            sys,
            "argv",
            ["uvicorn", "services.main:app", "--host", "0.0.0.0", "--port", "8000"],
        ):
            async with lifespan(app):
                transport = httpx.ASGITransport(app=app)
                async with httpx.AsyncClient(transport=transport, base_url="http://192.168.1.10:8000") as client:
                    health_resp = await client.get("/api/health")
                    self.assertEqual(health_resp.status_code, 200)
                    self.assertTrue(health_resp.json()["auth_required"])

                    # 未登录访问受保护接口必须返回 401
                    for path in ("/api/stats", "/api/projects/", "/api/auth/me"):
                        unauth_resp = await client.get(path)
                        self.assertEqual(unauth_resp.status_code, 401, f"{path}: {unauth_resp.text}")

                    # 登录后携带 Bearer Token 可正常访问
                    login_resp = await client.post(
                        "/api/auth/login",
                        json={
                            "email": "admin@a9test.local",
                            "password": "StrongPass#2026",
                        },
                    )
                    self.assertEqual(login_resp.status_code, 200, login_resp.text)
                    token = login_resp.json()["token"]
                    authed_resp = await client.get(
                        "/api/stats",
                        headers={"Authorization": f"Bearer {token}"},
                    )
                    self.assertEqual(authed_resp.status_code, 200, authed_resp.text)

    async def test_postgresql_default_auth_with_lan_bind_passes_and_enforces_401(self) -> None:
        # 1) PostgreSQL + 默认 BMP_AUTH_ENABLED=auto + 非回环监听：配置与运行时解析均放行
        os.environ["BMP_DB_TYPE"] = "postgresql"
        os.environ["BMP_AUTH_ENABLED"] = "auto"
        os.environ["BMP_HOST"] = "0.0.0.0"
        reset_settings()
        pg_settings = get_settings()
        self.assertTrue(pg_settings.is_auth_required())
        runtime_host = _resolve_runtime_bind_host(
            pg_settings,
            argv=["services.main:app", "--host", "0.0.0.0", "--port", "8000"],
        )
        self.assertEqual(pg_settings.validate_network_exposure(runtime_host), "0.0.0.0")

        # 2) 验证 PostgreSQL 鉴权语义下 API 未登录返回 401（在测试库复用 SQLite 引擎并覆盖 effective_db_type）
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_AUTH_ENABLED"] = "auto"
        os.environ["BMP_HOST"] = "0.0.0.0"
        reset_settings()
        with (
            patch.object(Settings, "effective_db_type", return_value="postgresql"),
            patch.object(sys, "argv", ["uvicorn", "services.main:app", "--host", "0.0.0.0"]),
        ):
            # 需要数据库初始化走 SQLite URL，仅在校验与请求阶段体现 postgresql 默认鉴权
            with patch.object(
                Settings,
                "get_database_url",
                return_value=f"sqlite+aiosqlite:///{self._db_path.as_posix()}",
            ):
                async with lifespan(app):
                    transport = httpx.ASGITransport(app=app)
                    async with httpx.AsyncClient(
                        transport=transport, base_url="http://192.168.1.10:8000"
                    ) as client:
                        health_resp = await client.get("/api/health")
                        self.assertEqual(health_resp.status_code, 200)
                        self.assertEqual(health_resp.json()["db_type"], "postgresql")
                        self.assertTrue(health_resp.json()["auth_required"])

                        unauth_resp = await client.get("/api/stats")
                        self.assertEqual(unauth_resp.status_code, 401)


class ElectronAndDockerComposeCompatibilityTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        self._empty_env_file = Path(self._tmp_dir.name) / ".env.empty"
        self._empty_env_file.write_text("", encoding="utf-8")
        self._db_path = Path(self._tmp_dir.name) / "electron_compat.db"

        _clear_bmp_host_auth_env()
        os.environ["BMP_ENV_FILE"] = str(self._empty_env_file)
        os.environ["BMP_DATA_DIR"] = self._tmp_dir.name
        os.environ["BMP_SQLITE_PATH"] = str(self._db_path)
        os.environ["BMP_DISABLE_NEWS_SCHEDULER"] = "1"
        os.environ["BMP_DEBUG"] = "false"

        await close_db()
        reset_settings()

    async def asyncTearDown(self) -> None:
        await close_db()
        os.environ.clear()
        os.environ.update(self._orig_env)
        reset_settings()
        self._tmp_dir.cleanup()

    async def test_electron_loopback_launch_and_health_contract(self) -> None:
        backend_manager_js = REPO_ROOT / "packages" / "desktop" / "main" / "backendManager.js"
        self.assertTrue(backend_manager_js.is_file())

        # 模拟 Electron 默认本地单机后端启动环境：127.0.0.1 + SQLite + BMP_AUTH_ENABLED=false
        os.environ["BMP_HOST"] = "127.0.0.1"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_AUTH_ENABLED"] = "false"
        reset_settings()

        with patch.object(
            sys,
            "argv",
            ["uvicorn", "services.main:app", "--host", "127.0.0.1", "--port", "18080"],
        ):
            async with lifespan(app):
                transport = httpx.ASGITransport(app=app)
                async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1:18080") as client:
                    resp = await client.get("/api/health")
                    self.assertEqual(resp.status_code, 200)
                    health_data = resp.json()

        self.assertEqual(health_data["status"], "ok")
        self.assertEqual(health_data["app"], "BidMaster Pro")
        self.assertEqual(health_data["db_type"], "sqlite")
        self.assertFalse(health_data["auth_required"])

        # 若当前环境安装了 node，直接执行 Electron backendManager.js 校验默认参数与健康契约
        node_bin = shutil.which("node")
        if node_bin:
            script = (
                f"const bm = require({json.dumps(str(backend_manager_js))});"
                "const fakeApp = { isPackaged: false, getPath: () => '/tmp' };"
                f"const mgr = new bm.BackendManager({{ app: fakeApp, repoRoot: {json.dumps(str(REPO_ROOT))} }});"
                "const launch = mgr.resolveLaunchCommand(18080);"
                "const env = mgr.buildChildEnv(18080);"
                f"const reusable = bm.isReusableLocalStandaloneHealth({json.dumps(health_data)});"
                "console.log(JSON.stringify({"
                "  defaultHost: mgr.host,"
                "  launchArgs: launch ? launch.args : [],"
                "  envHost: env.BMP_HOST,"
                "  envDb: env.BMP_DB_TYPE,"
                "  envAuth: env.BMP_AUTH_ENABLED,"
                "  reusable"
                "}));"
            )
            proc = subprocess.run(
                [node_bin, "-e", script],
                capture_output=True,
                text=True,
                check=True,
                timeout=10,
            )
            js_result = json.loads(proc.stdout.strip())
            self.assertEqual(js_result["defaultHost"], "127.0.0.1")
            self.assertIn("--host", js_result["launchArgs"])
            self.assertEqual(
                js_result["launchArgs"][js_result["launchArgs"].index("--host") + 1],
                "127.0.0.1",
            )
            self.assertEqual(js_result["envHost"], "127.0.0.1")
            self.assertEqual(js_result["envDb"], "sqlite")
            self.assertEqual(js_result["envAuth"], "false")
            self.assertTrue(js_result["reusable"])

    def test_standard_docker_compose_configs_compatible(self) -> None:
        dockerfile_path = REPO_ROOT / "docker" / "Dockerfile.api"
        dockerfile_text = dockerfile_path.read_text(encoding="utf-8")
        cmd_match = re.search(r'^CMD\s+(\[.*\])$', dockerfile_text, flags=re.MULTILINE)
        self.assertIsNotNone(cmd_match, "docker/Dockerfile.api 应包含 JSON 格式 CMD")
        cmd_tokens = json.loads(cmd_match.group(1))
        dockerfile_host = extract_cli_bind_host(cmd_tokens)
        self.assertEqual(dockerfile_host, "0.0.0.0")

        # 1) 验证 docker-compose.yml
        compose_std = yaml.safe_load((REPO_ROOT / "docker-compose.yml").read_text(encoding="utf-8"))
        api_env_std = compose_std["services"]["api"]["environment"]
        std_db_type = _expand_compose_default(api_env_std.get("BMP_DB_TYPE", "postgresql"))
        std_auth = _expand_compose_default(api_env_std.get("BMP_AUTH_ENABLED", "auto"))

        std_settings = Settings(_env_file=None, db_type=std_db_type, auth_enabled=std_auth, host="")
        self.assertEqual(std_settings.effective_db_type(), "postgresql")
        self.assertTrue(std_settings.is_auth_required())
        self.assertEqual(std_settings.validate_network_exposure(dockerfile_host), "0.0.0.0")

        # 2) 验证 docker-compose.1panel.yml（结合默认环境变量与 .env.example 默认值）
        compose_1panel = yaml.safe_load(
            (REPO_ROOT / "docker-compose.1panel.yml").read_text(encoding="utf-8")
        )
        api_env_1panel = compose_1panel["services"]["api"]["environment"]
        env_example_values = start.load_env_file_values(REPO_ROOT / ".env.example")
        panel_db_type = _expand_compose_default(
            api_env_1panel.get("BMP_DB_TYPE") or env_example_values.get("BMP_DB_TYPE", "postgresql")
        )
        panel_auth = _expand_compose_default(
            api_env_1panel.get("BMP_AUTH_ENABLED")
            or env_example_values.get("BMP_AUTH_ENABLED", "auto")
        )

        panel_settings = Settings(
            _env_file=None,
            db_type=panel_db_type,
            auth_enabled=panel_auth,
            host="",
        )
        self.assertEqual(panel_settings.effective_db_type(), "postgresql")
        self.assertTrue(panel_settings.is_auth_required())
        self.assertEqual(panel_settings.validate_network_exposure(dockerfile_host), "0.0.0.0")

        # 3) 若 Docker 容器误将 BMP_AUTH_ENABLED 强制改为 false，非回环 0.0.0.0 仍会被拦截
        unsafe_compose_settings = Settings(
            _env_file=None,
            db_type=std_db_type,
            auth_enabled="false",
            host="",
        )
        with self.assertRaises(ValueError):
            unsafe_compose_settings.validate_network_exposure(dockerfile_host)


if __name__ == "__main__":
    unittest.main()
