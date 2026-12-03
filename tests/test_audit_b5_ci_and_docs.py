"""B5 回归测试：.gitignore 测试放行、PR CI 门禁工作流与 macOS 启动文档/脚本一致性。

覆盖范围：
1. .gitignore 移除 /tests/* 屏蔽规则，git check-ignore 确认 tests/ 下新增测试文件不被忽略，
   且 tests/__pycache__/foo.pyc 等缓存仍被忽略；
2. .github/workflows/ci.yml YAML 结构与关键门禁校验（pull_request + push 触发、最小只读权限、
   concurrency、Python >=3.12 后端 unittest discover 与非零测试数防空跑校验、Node >=26 前端
   npm ci + ELECTRON_SKIP_BINARY_DOWNLOAD + npm test + npm run build），且不破坏 build-desktop.yml；
3. README.md 与 start.py 彻底清除已删除的 start.command 引用，所有文档提及的启动脚本真实存在，
   且 ./start.sh --dry-run --no-pause 实测退出码为 0。
"""

from __future__ import annotations

import json
import os
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any

import yaml

import start

REPO_ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS_DIR = REPO_ROOT / ".github" / "workflows"
CI_WORKFLOW_PATH = WORKFLOWS_DIR / "ci.yml"
BUILD_DESKTOP_WORKFLOW_PATH = WORKFLOWS_DIR / "build-desktop.yml"
DESKTOP_PACKAGE_JSON_PATH = REPO_ROOT / "packages" / "desktop" / "package.json"


def _parse_version_tuple(raw_version: object) -> tuple[int, ...]:
    """从版本号字符串（如 '3.12'、'26'、'>=26.0.0'）提取数字版本元组。"""
    match = re.search(r"(\d+(?:\.\d+)*)", str(raw_version or ""))
    if not match:
        return ()
    return tuple(int(part) for part in match.group(1).split("."))


def _extract_workflow_triggers(workflow: dict[str, Any]) -> Any:
    """兼容 PyYAML (YAML 1.1) 将顶层 `on:` 解析为布尔 True 键的行为。"""
    if "on" in workflow:
        return workflow["on"]
    if True in workflow:
        return workflow[True]
    return None


def _is_repo_venv_ready(venv_python: Path) -> bool:
    """检查仓库根目录下 .venv/bin/python 是否存在且已具备 start.sh 所需核心依赖。"""
    if not venv_python.exists() or not os.access(venv_python, os.X_OK):
        return False
    probe = subprocess.run(
        [
            str(venv_python),
            "-c",
            (
                "import sys; "
                "assert sys.version_info >= (3, 12); "
                "import fastapi, uvicorn, sqlalchemy, pydantic, litellm, aiosqlite"
            ),
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=False,
    )
    return probe.returncode == 0


class GitignoreTests(unittest.TestCase):
    def test_gitignore_does_not_block_tests_directory(self) -> None:
        gitignore_text = (REPO_ROOT / ".gitignore").read_text(encoding="utf-8")
        lines = [line.strip() for line in gitignore_text.splitlines()]
        self.assertNotIn("/tests/*", lines)
        self.assertNotIn("!/tests/test_knowledge_reindex.py", lines)

    def test_git_check_ignore_allows_tests_and_ignores_pycache(self) -> None:
        allowed_paths = [
            "tests/test_xxx.py",
            "tests/test_audit_b5_ci_and_docs.py",
            "tests/test_audit_a9_host_auth.py",
            "tests/subdir/test_nested_case.py",
        ]
        for rel_path in allowed_paths:
            with self.subTest(allowed_path=rel_path):
                res = subprocess.run(
                    ["git", "check-ignore", "--no-index", "-v", rel_path],
                    cwd=REPO_ROOT,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(
                    res.returncode,
                    1,
                    f"{rel_path} 不应被 .gitignore 忽略，实际命中规则: {res.stdout.strip()}",
                )

        # 未跟踪新文件直接调用 git check-ignore（不带 --no-index）也不应被忽略
        untracked_probe = subprocess.run(
            ["git", "check-ignore", "-v", "tests/test_xxx.py"],
            cwd=REPO_ROOT,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(
            untracked_probe.returncode,
            1,
            f"tests/test_xxx.py 不应被忽略，实际输出: {untracked_probe.stdout.strip()}",
        )

        ignored_paths = [
            "tests/__pycache__/foo.pyc",
            "tests/__pycache__/test_xxx.cpython-312.pyc",
            "tests/foo.pyc",
        ]
        for rel_path in ignored_paths:
            with self.subTest(ignored_path=rel_path):
                res = subprocess.run(
                    ["git", "check-ignore", "--no-index", "-v", rel_path],
                    cwd=REPO_ROOT,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(
                    res.returncode,
                    0,
                    f"{rel_path} 应继续被 .gitignore 忽略，实际 stderr: {res.stderr.strip()}",
                )


class CiWorkflowTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        if not CI_WORKFLOW_PATH.exists():
            raise AssertionError(f"缺少 PR CI 工作流文件: {CI_WORKFLOW_PATH}")
        cls.ci_text = CI_WORKFLOW_PATH.read_text(encoding="utf-8")
        cls.ci_data = yaml.safe_load(cls.ci_text)

    def test_existing_release_workflow_is_preserved_and_valid(self) -> None:
        self.assertTrue(BUILD_DESKTOP_WORKFLOW_PATH.exists(), "不得删除既有的 build-desktop.yml")
        release_workflow = yaml.safe_load(BUILD_DESKTOP_WORKFLOW_PATH.read_text(encoding="utf-8"))
        self.assertIsInstance(release_workflow, dict)
        self.assertIn("jobs", release_workflow)
        self.assertIn("build", release_workflow["jobs"])

    def test_ci_triggers_permissions_and_concurrency(self) -> None:
        self.assertIsInstance(self.ci_data, dict)

        triggers = _extract_workflow_triggers(self.ci_data)
        self.assertIsNotNone(triggers, "ci.yml 必须声明 on 触发器")
        if isinstance(triggers, dict):
            self.assertIn("pull_request", triggers)
            self.assertIn("push", triggers)
            push_cfg = triggers["push"]
            if isinstance(push_cfg, dict) and "branches" in push_cfg:
                self.assertIn("main", push_cfg["branches"])
        elif isinstance(triggers, list):
            self.assertIn("pull_request", triggers)
            self.assertIn("push", triggers)
        else:
            self.fail(f"不支持的触发器格式: {triggers!r}")

        permissions = self.ci_data.get("permissions")
        self.assertIsInstance(permissions, dict, "ci.yml 应显式声明最小只读 permissions")
        self.assertEqual(permissions.get("contents"), "read")
        for perm_key, perm_val in permissions.items():
            self.assertNotEqual(
                str(perm_val).lower(),
                "write",
                f"CI 门禁工作流不应申请写权限: {perm_key}={perm_val}",
            )

        concurrency = self.ci_data.get("concurrency")
        self.assertIsInstance(concurrency, dict, "ci.yml 应配置 concurrency 避免重复排队")
        self.assertTrue(str(concurrency.get("group") or "").strip())

    def test_ci_backend_job_runs_python_312_and_unittest_discover_with_nonzero_guard(self) -> None:
        jobs = self.ci_data.get("jobs") or {}
        self.assertIsInstance(jobs, dict)

        backend_jobs = [
            (job_id, job_cfg)
            for job_id, job_cfg in jobs.items()
            if isinstance(job_cfg, dict)
            and any(
                str(step.get("uses") or "").startswith("actions/setup-python@")
                for step in (job_cfg.get("steps") or [])
                if isinstance(step, dict)
            )
        ]
        self.assertTrue(backend_jobs, "ci.yml 必须包含配置 actions/setup-python 的后端测试 Job")

        _job_id, backend_job = backend_jobs[0]
        steps = [step for step in (backend_job.get("steps") or []) if isinstance(step, dict)]

        py_step = next(
            step
            for step in steps
            if str(step.get("uses") or "").startswith("actions/setup-python@")
        )
        py_version = _parse_version_tuple((py_step.get("with") or {}).get("python-version"))
        self.assertGreaterEqual(
            py_version,
            (3, 12),
            f"后端 CI Python 版本必须 >= 3.12，实际: {py_step.get('with')}",
        )

        run_scripts = [str(step.get("run") or "") for step in steps if step.get("run")]
        all_backend_runs = "\n".join(run_scripts)
        self.assertRegex(
            all_backend_runs,
            r"pip\s+install\s+-e\s+",
            "后端 CI 必须通过 pip install -e 安装项目及测试依赖",
        )

        test_step = next(
            (
                step
                for step in steps
                if "unittest" in str(step.get("run") or "")
                and "discover" in str(step.get("run") or "")
            ),
            None,
        )
        self.assertIsNotNone(test_step, "后端 CI 必须实际运行 python -m unittest discover")
        test_run = str(test_step.get("run") or "")
        self.assertRegex(test_run, r"-s\s+tests\b")
        self.assertRegex(test_run, r'-p\s+["\']?test_\*\.py["\']?')
        self.assertIn(
            "Ran ",
            test_run,
            "后端 CI 必须校验 unittest 实际执行了非零个测试用例（防空跑 0 tests 假绿）",
        )
        self.assertRegex(
            test_run,
            r"(<=|==)\s*0",
            "后端 CI 必须在测试数为 0 时显式失败退出",
        )

    def test_ci_frontend_job_matches_node_engine_and_runs_test_and_build(self) -> None:
        desktop_pkg = json.loads(DESKTOP_PACKAGE_JSON_PATH.read_text(encoding="utf-8"))
        required_node = _parse_version_tuple((desktop_pkg.get("engines") or {}).get("node"))
        self.assertGreaterEqual(required_node, (26,))

        jobs = self.ci_data.get("jobs") or {}
        frontend_jobs = [
            (job_id, job_cfg)
            for job_id, job_cfg in jobs.items()
            if isinstance(job_cfg, dict)
            and any(
                str(step.get("uses") or "").startswith("actions/setup-node@")
                for step in (job_cfg.get("steps") or [])
                if isinstance(step, dict)
            )
        ]
        self.assertTrue(frontend_jobs, "ci.yml 必须包含配置 actions/setup-node 的前端测试与构建 Job")

        _job_id, frontend_job = frontend_jobs[0]
        steps = [step for step in (frontend_job.get("steps") or []) if isinstance(step, dict)]

        node_step = next(
            step
            for step in steps
            if str(step.get("uses") or "").startswith("actions/setup-node@")
        )
        node_version = _parse_version_tuple((node_step.get("with") or {}).get("node-version"))
        self.assertGreaterEqual(
            node_version[:1],
            required_node[:1],
            f"前端 CI Node.js 版本必须 >= {required_node[0]}，实际: {node_step.get('with')}",
        )

        default_wd = (
            ((frontend_job.get("defaults") or {}).get("run") or {}).get("working-directory")
            or ""
        )

        def _step_wd(step: dict[str, Any]) -> str:
            return str(step.get("working-directory") or default_wd)

        install_step = next(
            (step for step in steps if "npm ci" in str(step.get("run") or "")),
            None,
        )
        self.assertIsNotNone(install_step, "前端 CI 必须使用 npm ci 安装 packages/desktop 依赖")
        self.assertEqual(_step_wd(install_step), "packages/desktop")
        install_run = str(install_step.get("run") or "")
        self.assertIn("registry.npmmirror.com", install_run)
        self.assertIn("registry.npmjs.org", install_run)

        job_env = frontend_job.get("env") or {}
        install_env = install_step.get("env") or {}
        skip_download = str(
            install_env.get("ELECTRON_SKIP_BINARY_DOWNLOAD")
            or job_env.get("ELECTRON_SKIP_BINARY_DOWNLOAD")
            or ""
        )
        self.assertEqual(
            skip_download,
            "1",
            "前端 CI 依赖安装步骤应配置 ELECTRON_SKIP_BINARY_DOWNLOAD=1 加速安装",
        )

        test_step = next(
            (step for step in steps if re.search(r"\bnpm\s+test\b", str(step.get("run") or ""))),
            None,
        )
        self.assertIsNotNone(test_step, "前端 CI 必须执行 npm test")
        self.assertEqual(_step_wd(test_step), "packages/desktop")

        build_step = next(
            (
                step
                for step in steps
                if re.search(r"\bnpm\s+run\s+build\b", str(step.get("run") or ""))
            ),
            None,
        )
        self.assertIsNotNone(build_step, "前端 CI 必须执行 npm run build")
        self.assertEqual(_step_wd(build_step), "packages/desktop")


class DocsAndStartupScriptTests(unittest.TestCase):
    def test_no_missing_start_command_references(self) -> None:
        self.assertFalse(
            (REPO_ROOT / "start.command").exists(),
            "仓库不应再残留已废弃的 start.command 文件",
        )

        readme_text = (REPO_ROOT / "README.md").read_text(encoding="utf-8")
        start_py_text = (REPO_ROOT / "start.py").read_text(encoding="utf-8")
        help_text = start.build_parser().format_help()

        self.assertNotIn("start.command", readme_text.lower())
        self.assertNotIn("start.command", start_py_text.lower())
        self.assertNotIn("start.command", help_text.lower())
        self.assertIn("start.sh", help_text)
        self.assertIn("start.bat", help_text)

    def test_readme_referenced_startup_scripts_exist(self) -> None:
        readme_text = (REPO_ROOT / "README.md").read_text(encoding="utf-8")

        self.assertIn("./start.sh", readme_text)
        self.assertIn("chmod +x start.sh", readme_text)
        self.assertIn("python3 start.py", readme_text)
        self.assertIn("start.bat", readme_text)

        # 文档中提及的每一个 start.* 脚本名都必须在仓库根目录真实存在
        mentioned_start_scripts = set(re.findall(r"\bstart\.[A-Za-z0-9_]+\b", readme_text))
        self.assertTrue(
            {"start.py", "start.sh", "start.bat"}.issubset(mentioned_start_scripts),
            f"README.md 应涵盖 start.py / start.sh / start.bat，实际匹配: {mentioned_start_scripts}",
        )
        for script_name in sorted(mentioned_start_scripts):
            with self.subTest(script_name=script_name):
                self.assertTrue(
                    (REPO_ROOT / script_name).is_file(),
                    f"README.md 引用的启动脚本不存在: {script_name}",
                )

        if os.name != "nt":
            start_sh = REPO_ROOT / "start.sh"
            self.assertTrue(os.access(start_sh, os.X_OK), "start.sh 应具备可执行权限 (+x)")
            syntax_check = subprocess.run(
                ["bash", "-n", str(start_sh)],
                cwd=REPO_ROOT,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(
                syntax_check.returncode,
                0,
                f"start.sh 语法检查失败: {syntax_check.stderr}",
            )

    @unittest.skipIf(os.name == "nt", "start.sh 为 POSIX/macOS 启动脚本")
    def test_start_sh_dry_run_no_pause_returns_zero(self) -> None:
        env = dict(os.environ)
        for key in (
            "BMP_HOST",
            "BMP_DB_TYPE",
            "BMP_AUTH_ENABLED",
            "BMP_DATABASE_URL",
            "BMP_ENV_FILE",
        ):
            env.pop(key, None)
        env["PYTHONPATH"] = str(REPO_ROOT)

        with tempfile.TemporaryDirectory(prefix="bidmaster-b5-start-sh-") as tmp_name:
            tmp_dir = Path(tmp_name)
            empty_env = tmp_dir / ".env.empty"
            empty_env.write_text("", encoding="utf-8")
            env["BMP_ENV_FILE"] = str(empty_env)

            repo_venv_python = REPO_ROOT / ".venv" / "bin" / "python"
            if _is_repo_venv_ready(repo_venv_python):
                run_cwd = REPO_ROOT
            else:
                # 在干净 checkout / git worktree / CI Runner 中无仓库内 .venv，
                # 在隔离临时目录复制 start.sh、软链 start.py，并把 .venv/bin/python 指向当前测试解释器，
                # 避免测试过程中向工作区创建 .venv 或触发联网 pip install。
                staged_start_sh = tmp_dir / "start.sh"
                shutil.copy2(REPO_ROOT / "start.sh", staged_start_sh)
                (tmp_dir / "start.py").symlink_to(REPO_ROOT / "start.py")
                venv_bin = tmp_dir / ".venv" / "bin"
                venv_bin.mkdir(parents=True, exist_ok=True)
                shim_python = venv_bin / "python"
                shim_python.write_text(
                    f"#!/usr/bin/env sh\nexec {shlex.quote(sys.executable)} \"$@\"\n",
                    encoding="utf-8",
                )
                shim_python.chmod(
                    shim_python.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH
                )
                run_cwd = tmp_dir

            res = subprocess.run(
                ["./start.sh", "--dry-run", "--no-pause"],
                cwd=run_cwd,
                env=env,
                capture_output=True,
                text=True,
                timeout=30,
                check=False,
            )

        combined_output = f"{res.stdout}\n{res.stderr}"
        self.assertEqual(
            res.returncode,
            0,
            f"./start.sh --dry-run --no-pause 执行失败 (rc={res.returncode}):\n{combined_output}",
        )
        self.assertIn("Dry-run 校验完成", res.stdout)
        self.assertIn("--host 127.0.0.1", res.stdout)
        self.assertNotIn("start.command", combined_output.lower())


if __name__ == "__main__":
    unittest.main()
