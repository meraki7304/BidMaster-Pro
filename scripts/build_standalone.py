#!/usr/bin/env python3
"""
BidMaster Pro 全内置单机桌面安装包一键构建总控脚本。

串联完整 5 步交付链路：
  Step 1: 环境自检与自动补齐（.venv Python / PyInstaller / Node & npm / 多尺寸桌面图标）
  Step 2: 编译内置 FastAPI 单机后端（scripts/build_backend.py）
  Step 3: 内置后端真实启动冒烟测试（随机空闲端口 + 隔离 userData + SQLite /api/health）
  Step 4: 编译前端并构建 Electron 安装包（NSIS 安装向导或免安装 --dir 目录）
  Step 5: 扫描 packages/desktop/release/ 并打印产物绝对路径与体积清单

用法示例:
    python scripts/build_standalone.py
    python scripts/build_standalone.py --dry-run
    python scripts/build_standalone.py --dir-only
    python scripts/build_standalone.py --skip-backend
"""

from __future__ import annotations

import argparse
import collections
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Mapping, Sequence

REPO_ROOT = Path(__file__).resolve().parents[1]
DESKTOP_DIR = REPO_ROOT / "packages" / "desktop"
BACKEND_SCRIPT = REPO_ROOT / "scripts" / "build_backend.py"
BACKEND_DIST_DIR = DESKTOP_DIR / "backend-dist"
DESKTOP_BUILD_DIR = DESKTOP_DIR / "build"
DESKTOP_RELEASE_DIR = DESKTOP_DIR / "release"
DESKTOP_LOGO_PNG = DESKTOP_DIR / "logo.png"

BACKEND_EXE_NAME = "bidmaster-server.exe" if sys.platform == "win32" else "bidmaster-server"

ICON_SIZES: list[tuple[int, int]] = [
    (16, 16),
    (32, 32),
    (48, 48),
    (64, 64),
    (128, 128),
    (256, 256),
]
ICON_PNG_SIZE: tuple[int, int] = (512, 512)
CORE_PYTHON_MODULES: list[str] = ["fastapi", "uvicorn", "sqlalchemy", "aiosqlite", "PIL"]

INSTALLER_EXTENSIONS: set[str] = {
    ".exe",
    ".dmg",
    ".appimage",
    ".deb",
    ".rpm",
    ".msi",
    ".zip",
}


def format_cmd(cmd: Sequence[str]) -> str:
    """将命令参数列表格式化为适合终端展示的字符串。"""
    parts = []
    for part in cmd:
        text = str(part)
        if not text or any(ch in text for ch in (" ", "\t", '"')):
            escaped = text.replace('"', '\\"')
            parts.append(f'"{escaped}"')
        else:
            parts.append(text)
    return " ".join(parts)


def compute_path_size_bytes(target: Path) -> int:
    """计算单个文件或目录树的总字节数。"""
    if not target.exists():
        return 0
    if target.is_file():
        return target.stat().st_size
    total = 0
    for item in target.rglob("*"):
        if item.is_file():
            try:
                total += item.stat().st_size
            except OSError:
                pass
    return total


def resolve_python_executable(repo_root: Path = REPO_ROOT) -> Path:
    """优先返回仓库 ./.venv 内的 Python，否则回退当前 sys.executable。"""
    candidate = (
        repo_root / ".venv" / "Scripts" / "python.exe"
        if sys.platform == "win32"
        else repo_root / ".venv" / "bin" / "python"
    )
    if candidate.is_file():
        return candidate
    return Path(sys.executable)


def resolve_npm_executable() -> str:
    """定位 npm 可执行文件（Windows 优先 npm.cmd）。"""
    if sys.platform == "win32":
        return shutil.which("npm.cmd") or shutil.which("npm") or "npm.cmd"
    return shutil.which("npm") or "npm"


def resolve_npx_executable() -> str:
    """定位 npx 可执行文件（Windows 优先 npx.cmd）。"""
    if sys.platform == "win32":
        return shutil.which("npx.cmd") or shutil.which("npx") or "npx.cmd"
    return shutil.which("npx") or "npx"


def resolve_electron_builder_command(desktop_dir: Path = DESKTOP_DIR) -> list[str]:
    """定位 electron-builder 调用命令（优先本地 node_modules/.bin）。"""
    bin_name = "electron-builder.cmd" if sys.platform == "win32" else "electron-builder"
    local_bin = desktop_dir / "node_modules" / ".bin" / bin_name
    if local_bin.is_file():
        return [str(local_bin)]
    return [resolve_npx_executable(), "--no-install", "electron-builder"]


def check_python_module(python_exe: Path, module_name: str) -> bool:
    """检查目标 Python 环境中是否可导入指定模块。"""
    code = f"import importlib.util, sys; sys.exit(0 if importlib.util.find_spec({module_name!r}) else 1)"
    result = subprocess.run(
        [str(python_exe), "-c", code],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return result.returncode == 0


def validate_ico_file(
    ico_path: Path,
    *,
    required_sizes: Sequence[tuple[int, int]] = ICON_SIZES,
) -> tuple[bool, list[tuple[int, int]], str]:
    """校验 Windows ICO 文件头、图像尺寸（<=256x256）以及多尺寸完整性。"""
    if not ico_path.is_file():
        return False, [], f"图标文件不存在: {ico_path}"

    try:
        data = ico_path.read_bytes()
    except OSError as exc:
        return False, [], f"无法读取图标文件: {exc}"

    if len(data) < 6:
        return False, [], "ICO 文件头长度不足 6 字节"

    reserved, image_type, count = struct.unpack("<HHH", data[:6])
    if reserved != 0 or image_type != 1 or count <= 0:
        return False, [], f"非法 ICO 文件头: reserved={reserved}, type={image_type}, count={count}"

    header_end = 6 + count * 16
    if len(data) < header_end:
        return False, [], f"ICO 目录项截断: 期望至少 {header_end} 字节，实际 {len(data)} 字节"

    found_sizes: list[tuple[int, int]] = []
    for idx in range(count):
        offset = 6 + idx * 16
        width_raw, height_raw, _colors, _res, _planes, _bpp, size_bytes, img_offset = struct.unpack(
            "<BBBBHHII", data[offset : offset + 16]
        )
        width = 256 if width_raw == 0 else width_raw
        height = 256 if height_raw == 0 else height_raw
        if width > 256 or height > 256:
            return False, found_sizes, f"ICO 第 {idx} 项尺寸超限: {width}x{height}"
        if img_offset + size_bytes > len(data):
            return False, found_sizes, f"ICO 第 {idx} 项数据越界"
        found_sizes.append((width, height))

    missing = [size for size in required_sizes if size not in found_sizes]
    if missing:
        return False, found_sizes, f"ICO 缺少必需尺寸: {missing}（当前包含: {found_sizes}）"

    return True, found_sizes, "ok"


def validate_png_icon(
    png_path: Path,
    *,
    expected_size: tuple[int, int] = ICON_PNG_SIZE,
) -> tuple[bool, tuple[int, int] | None, str]:
    """校验 PNG 图标文件存在且尺寸符合预期。"""
    if not png_path.is_file():
        return False, None, f"PNG 图标不存在: {png_path}"
    try:
        from PIL import Image

        with Image.open(png_path) as img:
            if img.format != "PNG":
                return False, img.size, f"非 PNG 格式: {img.format}"
            if img.size != expected_size:
                return False, img.size, f"PNG 尺寸不匹配: 实际 {img.size}，期望 {expected_size}"
            return True, img.size, "ok"
    except Exception as exc:
        return False, None, f"无法校验 PNG 图标: {exc}"


def ensure_desktop_icons(
    source_png: Path = DESKTOP_LOGO_PNG,
    build_dir: Path = DESKTOP_BUILD_DIR,
    *,
    force: bool = False,
) -> tuple[Path, Path]:
    """基于 logo.png 自动生成/校验标准多尺寸 icon.ico（16~256）与 512x512 icon.png。"""
    if not source_png.is_file():
        raise FileNotFoundError(f"未找到源图标文件: {source_png}")

    ico_path = build_dir / "icon.ico"
    png_path = build_dir / "icon.png"

    source_mtime = source_png.stat().st_mtime
    if not force:
        ico_ok, _, _ = validate_ico_file(ico_path)
        png_ok, _, _ = validate_png_icon(png_path)
        if (
            ico_ok
            and png_ok
            and ico_path.stat().st_mtime >= source_mtime
            and png_path.stat().st_mtime >= source_mtime
        ):
            return ico_path, png_path

    from PIL import Image

    build_dir.mkdir(parents=True, exist_ok=True)
    resampling = getattr(Image, "Resampling", Image).LANCZOS

    with Image.open(source_png) as raw_img:
        rgba = raw_img.convert("RGBA")
        # 若原图非正方形，居中填充为正方形，避免拉伸变形
        if rgba.width != rgba.height:
            side = max(rgba.width, rgba.height)
            canvas = Image.new("RGBA", (side, side), (0, 0, 0, 0))
            canvas.paste(rgba, ((side - rgba.width) // 2, (side - rgba.height) // 2))
            rgba = canvas

        icon_png_img = rgba.resize(ICON_PNG_SIZE, resampling)
        icon_png_img.save(png_path, format="PNG")

        # 显式构建各尺寸图帧并写入多尺寸 Windows ICO（最大 256x256，防止 NSIS/rcedit 报错）
        base_256 = rgba.resize((256, 256), resampling)
        base_256.save(ico_path, format="ICO", sizes=ICON_SIZES)

    ico_ok, sizes, reason = validate_ico_file(ico_path)
    if not ico_ok:
        raise RuntimeError(f"生成的 icon.ico 校验失败: {reason}")
    png_ok, png_size, png_reason = validate_png_icon(png_path)
    if not png_ok:
        raise RuntimeError(f"生成的 icon.png 校验失败: {png_reason}")

    print(f"[icons] 已生成多尺寸图标: {ico_path} ({len(sizes)} 尺寸), {png_path} ({png_size})")
    return ico_path, png_path


def find_free_port(host: str = "127.0.0.1") -> int:
    """在本机选取一个当前空闲的 TCP 端口。"""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind((host, 0))
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        return int(sock.getsockname()[1])


def build_smoke_test_env(
    user_data_dir: Path,
    port: int,
    *,
    host: str = "127.0.0.1",
    base_env: Mapping[str, str] | None = None,
) -> dict[str, str]:
    """构造与 Electron 打包态一致的隔离 SQLite 运行环境变量，并创建临时目录。"""
    env = dict(os.environ if base_env is None else base_env)
    # 清除外部数据库连接串、认证开关与分散路径覆写，确保测试完全通过 BMP_DATA_DIR 隔离在临时目录中
    for key in (
        "BMP_DATABASE_URL",
        "BMP_SQLITE_PATH",
        "BMP_CHROMA_DIR",
        "BMP_PROJECTS_ROOT",
        "BMP_UPLOADS_DIR",
        "BMP_EXPORTS_DIR",
        "BMP_CHECKPOINTS_DIR",
        "BMP_COMPANY_ASSETS_DIR",
        "BMP_AUTH_ENABLED",
    ):
        env.pop(key, None)

    data_dir = user_data_dir / "data"
    company_assets_dir = data_dir / "company_assets"
    chroma_dir = user_data_dir / "chroma_db"
    projects_root = user_data_dir / "projects"
    uploads_dir = user_data_dir / "uploads"
    exports_dir = user_data_dir / "exports"
    checkpoints_dir = user_data_dir / "checkpoints"

    for directory in (
        user_data_dir,
        data_dir,
        company_assets_dir,
        chroma_dir,
        projects_root,
        uploads_dir,
        exports_dir,
        checkpoints_dir,
    ):
        directory.mkdir(parents=True, exist_ok=True)

    env.update(
        {
            "BMP_HOST": host,
            "BMP_PORT": str(port),
            "BMP_DB_TYPE": "sqlite",
            "BMP_AUTH_ENABLED": "false",
            "BMP_DATA_DIR": str(user_data_dir),
            "PYTHONUTF8": "1",
            "PYTHONIOENCODING": "utf-8",
        }
    )
    return env


def probe_health_endpoint(url: str, *, timeout: float = 2.0) -> tuple[bool, dict | None, str]:
    """请求后端 /api/health 并验证单机 SQLite 就绪字段。"""
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    request = urllib.request.Request(url, headers={"Accept": "application/json"})
    try:
        with opener.open(request, timeout=timeout) as resp:
            status_code = getattr(resp, "status", resp.getcode())
            raw_body = resp.read().decode("utf-8", errors="replace")
            if status_code != 200:
                return False, None, f"HTTP {status_code}: {raw_body[:200]}"
            try:
                payload = json.loads(raw_body)
            except json.JSONDecodeError as exc:
                return False, None, f"返回非 JSON 响应: {exc}"
            if not isinstance(payload, dict):
                return False, None, f"响应格式异常: {type(payload).__name__}"

            ok = (
                payload.get("status") == "ok"
                and payload.get("db_type") == "sqlite"
                and payload.get("db_ready") is True
            )
            if ok:
                return True, payload, "ok"
            return (
                False,
                payload,
                f"健康检查未就绪: status={payload.get('status')!r}, "
                f"db_type={payload.get('db_type')!r}, db_ready={payload.get('db_ready')!r}",
            )
    except urllib.error.HTTPError as exc:
        return False, None, f"HTTP {exc.code}: {exc.reason}"
    except Exception as exc:
        return False, None, str(exc)


def terminate_process_tree(proc: subprocess.Popen, *, timeout: float = 5.0) -> None:
    """干净终止后端进程树（Windows 下使用 taskkill /T /F 兜底防孤儿进程）。"""
    if proc.poll() is not None:
        return

    if sys.platform == "win32":
        try:
            subprocess.run(
                ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=timeout,
            )
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
        try:
            proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            pass
        return

    try:
        proc.terminate()
        proc.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        try:
            proc.kill()
            proc.wait(timeout=timeout)
        except Exception:
            pass
    except Exception:
        pass


def _remove_dir_with_retry(target_dir: Path, *, retries: int = 8, delay: float = 0.25) -> None:
    """删除临时目录，兼容 Windows 进程退出后文件句柄短暂未释放的情况。"""
    if not target_dir.exists():
        return
    for attempt in range(retries):
        try:
            shutil.rmtree(target_dir)
            return
        except OSError:
            if attempt == retries - 1:
                shutil.rmtree(target_dir, ignore_errors=True)
                return
            time.sleep(delay)


def smoke_test_backend(
    backend_exe: Path | None = None,
    *,
    command: Sequence[str] | None = None,
    timeout: float = 45.0,
    poll_interval: float = 0.5,
    host: str = "127.0.0.1",
    port: int | None = None,
) -> dict:
    """真实启动内置后端并验证 SQLite 模式下的 /api/health 就绪。"""
    if command is None:
        if backend_exe is None:
            raise ValueError("必须提供 backend_exe 或 command")
        if not backend_exe.is_file():
            raise FileNotFoundError(f"内置后端可执行文件不存在: {backend_exe}")

    chosen_port = port if port is not None else find_free_port(host)
    health_url = f"http://{host}:{chosen_port}/api/health"
    tmp_dir = Path(tempfile.mkdtemp(prefix="bidmaster-smoke-"))
    log_buffer: collections.deque[str] = collections.deque(maxlen=80)
    proc: subprocess.Popen | None = None
    reader_thread: threading.Thread | None = None

    try:
        env = build_smoke_test_env(tmp_dir, chosen_port, host=host)
        launch_cmd = (
            list(command)
            if command is not None
            else [str(backend_exe), "--host", host, "--port", str(chosen_port)]
        )

        proc = subprocess.Popen(
            launch_cmd,
            cwd=str(tmp_dir),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
        )

        def _drain_logs() -> None:
            assert proc is not None
            if proc.stdout is None:
                return
            for line in proc.stdout:
                cleaned = line.rstrip("\r\n")
                if cleaned:
                    log_buffer.append(cleaned)

        reader_thread = threading.Thread(target=_drain_logs, daemon=True)
        reader_thread.start()

        deadline = time.monotonic() + timeout
        last_error = "尚未收到响应"

        while time.monotonic() < deadline:
            exit_code = proc.poll()
            if exit_code is not None:
                if reader_thread.is_alive():
                    reader_thread.join(timeout=1.0)
                recent = "\n".join(log_buffer) or "(无日志输出)"
                raise RuntimeError(
                    f"内置后端启动后提前退出（退出码 {exit_code}）。\n--- 最近后端日志 ---\n{recent}"
                )

            ok, payload, detail = probe_health_endpoint(health_url, timeout=min(2.0, max(0.5, timeout)))
            if ok and payload is not None:
                return {
                    "port": chosen_port,
                    "url": health_url,
                    "health": payload,
                    "logs": list(log_buffer),
                }

            last_error = detail
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            time.sleep(min(poll_interval, remaining))

        recent = "\n".join(log_buffer) or "(无日志输出)"
        raise RuntimeError(
            f"内置后端冒烟测试超时（{timeout:.1f}s 内未通过 {health_url} 校验；最后状态: {last_error}）。\n"
            f"--- 最近后端日志 ---\n{recent}"
        )
    finally:
        if proc is not None:
            terminate_process_tree(proc)
            if proc.stdout is not None:
                try:
                    proc.stdout.close()
                except Exception:
                    pass
        if reader_thread is not None and reader_thread.is_alive():
            reader_thread.join(timeout=1.5)
        _remove_dir_with_retry(tmp_dir)


def build_backend_step_command(
    python_exe: Path,
    *,
    onefile_backend: bool = False,
    clean: bool = False,
) -> list[str]:
    """构建 Step 2 调用 scripts/build_backend.py 的命令。"""
    cmd = [str(python_exe), str(BACKEND_SCRIPT)]
    if onefile_backend:
        cmd.append("--onefile")
    if clean:
        cmd.append("--clean")
    return cmd


def build_electron_step_commands(
    *,
    dir_only: bool = False,
    desktop_dir: Path = DESKTOP_DIR,
) -> tuple[list[str], list[str]]:
    """构建 Step 4 前端构建与 electron-builder 封包命令。"""
    npm_cmd = resolve_npm_executable()
    frontend_cmd = [npm_cmd, "run", "build"]

    eb_cmd = list(resolve_electron_builder_command(desktop_dir))
    if dir_only:
        eb_cmd.append("--dir")
    return frontend_cmd, eb_cmd


def collect_release_artifacts(release_dir: Path = DESKTOP_RELEASE_DIR) -> list[dict]:
    """扫描 release 目录，提取最终安装包文件及免安装 unpacked 目录清单。"""
    if not release_dir.exists():
        return []

    artifacts: list[dict] = []
    for entry in sorted(release_dir.iterdir(), key=lambda p: p.name.lower()):
        if entry.name.startswith("."):
            continue
        if entry.is_file():
            if entry.suffix.lower() in INSTALLER_EXTENSIONS:
                size_bytes = compute_path_size_bytes(entry)
                artifacts.append(
                    {
                        "path": entry.resolve(),
                        "kind": "installer",
                        "size_bytes": size_bytes,
                        "size_mb": round(size_bytes / (1024 * 1024), 2),
                    }
                )
        elif entry.is_dir():
            lower_name = entry.name.lower()
            if lower_name.endswith("-unpacked") or lower_name in {"mac", "mac-arm64", "mac-universal"}:
                size_bytes = compute_path_size_bytes(entry)
                artifacts.append(
                    {
                        "path": entry.resolve(),
                        "kind": "dir",
                        "size_bytes": size_bytes,
                        "size_mb": round(size_bytes / (1024 * 1024), 2),
                    }
                )
    return artifacts


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="build_standalone.py",
        description="BidMaster Pro 全内置单机桌面安装包一键构建总控脚本（5 步完整链路）。",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="仅打印完整 5 步执行计划与命令，不实际执行依赖安装、编译和打包",
    )
    parser.add_argument(
        "--dir-only",
        action="store_true",
        help="仅生成免安装绿色目录版（electron-builder --dir，例如 win-unpacked），速度更快且不受 NSIS 2GB 上限限制",
    )
    parser.add_argument(
        "--onefile-backend",
        action="store_true",
        help="内置后端使用 PyInstaller --onefile 单文件模式（默认 onedir 启动更快）",
    )
    parser.add_argument(
        "--skip-backend",
        action="store_true",
        help="跳过后端编译，直接复用已有的 packages/desktop/backend-dist/",
    )
    parser.add_argument(
        "--skip-smoke-test",
        action="store_true",
        help="跳过内置后端真实启动冒烟测试（默认开启，强烈建议保持开启）",
    )
    parser.add_argument(
        "--no-install",
        action="store_true",
        help="缺少 PyInstaller 或 packages/desktop/node_modules 时不自动执行 pip/npm 安装，直接报错退出",
    )
    parser.add_argument(
        "--clean",
        action="store_true",
        help="构建前清理历史后端构建缓存与桌面 release 输出目录",
    )
    parser.add_argument(
        "--smoke-timeout",
        type=float,
        default=45.0,
        help="内置后端冒烟启动健康检查超时时间（秒，默认 45）",
    )
    return parser.parse_args(argv)


def _run_checked(cmd: Sequence[str], *, cwd: Path, env: Mapping[str, str] | None = None, step: str) -> None:
    print(f"[{step}] 执行: {format_cmd(cmd)}")
    result = subprocess.run(list(cmd), cwd=str(cwd), env=dict(env) if env is not None else None)
    if result.returncode != 0:
        raise RuntimeError(f"{step} 失败（退出码 {result.returncode}）: {format_cmd(cmd)}")


def _platform_installer_labels(platform_name: str = sys.platform) -> tuple[str, str, str]:
    """按当前平台返回（安装包模式名, 安装包示例描述, 免安装目录示例描述）。"""
    if platform_name == "darwin":
        return (
            "macOS 安装包 (.dmg/.zip)",
            "macOS 单机安装包（如 BidMaster-Pro-*-mac-*.dmg / .zip）",
            "免安装应用目录（如 mac-arm64/ 或 mac/）",
        )
    if platform_name == "win32":
        return (
            "Windows NSIS 安装包 (.exe)",
            "Windows 单机安装包（如 BidMaster-Pro-*-win-x64.exe）",
            "免安装绿色目录（如 win-unpacked/）",
        )
    return (
        "Linux 安装包 (.AppImage)",
        "Linux 安装包（如 BidMaster-Pro-*-linux-*.AppImage）",
        "免安装目录（如 linux-unpacked/）",
    )


def run_build(args: argparse.Namespace) -> int:
    python_exe = resolve_python_executable(REPO_ROOT)
    npm_cmd = resolve_npm_executable()
    backend_exe = BACKEND_DIST_DIR / BACKEND_EXE_NAME
    installer_mode_label, installer_example, unpacked_example = _platform_installer_labels()

    print("=" * 64)
    print("  BidMaster Pro 单机完整安装包一键构建")
    print(f"  模式: {'DRY-RUN 预览' if args.dry_run else ('免安装目录版 (--dir-only)' if args.dir_only else installer_mode_label)}")
    print(f"  仓库根目录: {REPO_ROOT}")
    print("=" * 64)

    # ===== Step 1: 环境自检与自动补齐 =====
    print("\n[Step 1/5] 环境自检与自动补齐")
    print(f"  Python 解释器: {python_exe}")

    missing_core = [mod for mod in CORE_PYTHON_MODULES if not check_python_module(python_exe, mod)]
    if missing_core:
        msg = f"当前 Python 环境缺少核心依赖: {', '.join(missing_core)}，请先执行 {format_cmd([str(python_exe), '-m', 'pip', 'install', '-e', '.'])}"
        if args.dry_run:
            print(f"  [dry-run][警告] {msg}")
        else:
            raise RuntimeError(msg)
    else:
        print(f"  核心 Python 依赖就绪: {', '.join(CORE_PYTHON_MODULES)}")

    if not args.skip_backend:
        has_pyinstaller = check_python_module(python_exe, "PyInstaller")
        if not has_pyinstaller:
            install_pyi_cmd = [str(python_exe), "-m", "pip", "install", "pyinstaller"]
            if args.dry_run:
                if args.no_install:
                    print("  [dry-run][提示] 未检测到 PyInstaller，且指定了 --no-install，实际构建将报错退出。")
                else:
                    print(f"  [dry-run] 缺少 PyInstaller，将自动执行: {format_cmd(install_pyi_cmd)}")
            elif args.no_install:
                raise RuntimeError(
                    f"未检测到 PyInstaller 且已指定 --no-install。请手动执行: {format_cmd(install_pyi_cmd)}"
                )
            else:
                _run_checked(install_pyi_cmd, cwd=REPO_ROOT, step="Step 1/5")
        else:
            print("  PyInstaller 已就绪")

    node_exe = shutil.which("node")
    if not node_exe:
        msg = "未检测到 Node.js，请先安装 Node.js 26+ 并加入 PATH"
        if args.dry_run:
            print(f"  [dry-run][警告] {msg}")
        else:
            raise RuntimeError(msg)
    else:
        print(f"  Node.js: {node_exe} | npm: {npm_cmd}")

    node_modules_dir = DESKTOP_DIR / "node_modules"
    eb_pkg_dir = node_modules_dir / "electron-builder"
    if not node_modules_dir.is_dir() or not eb_pkg_dir.is_dir():
        npm_install_cmd = [npm_cmd, "install"]
        if args.dry_run:
            if args.no_install:
                print("  [dry-run][提示] 未检测到 packages/desktop/node_modules，且指定了 --no-install，实际构建将报错退出。")
            else:
                print(f"  [dry-run] 缺少前端依赖，将在 {DESKTOP_DIR} 执行: {format_cmd(npm_install_cmd)}")
        elif args.no_install:
            raise RuntimeError(
                f"未检测到 packages/desktop/node_modules 且已指定 --no-install。请手动在 {DESKTOP_DIR} 执行 npm install"
            )
        else:
            _run_checked(npm_install_cmd, cwd=DESKTOP_DIR, step="Step 1/5")
    else:
        print(f"  前端依赖就绪: {node_modules_dir}")

    ico_path = DESKTOP_BUILD_DIR / "icon.ico"
    png_path = DESKTOP_BUILD_DIR / "icon.png"
    if args.dry_run:
        ico_ok, ico_sizes, ico_reason = validate_ico_file(ico_path)
        png_ok, png_size, png_reason = validate_png_icon(png_path)
        if ico_ok and png_ok:
            print(f"  [dry-run] 桌面图标已就绪且校验通过: {ico_path} ({len(ico_sizes)} 尺寸), {png_path} ({png_size})")
        else:
            print(
                f"  [dry-run] 将基于 {DESKTOP_LOGO_PNG} 自动生成多尺寸图标 -> {ico_path} & {png_path} "
                f"(当前状态: ico={ico_reason}, png={png_reason})"
            )
    else:
        ensure_desktop_icons(DESKTOP_LOGO_PNG, DESKTOP_BUILD_DIR)

    # ===== Step 2: 编译内置后端 =====
    print("\n[Step 2/5] 编译内置后端 (PyInstaller)")
    if args.skip_backend:
        print(f"  已启用 --skip-backend，跳过后端编译，复用: {BACKEND_DIST_DIR}")
        if not args.dry_run and not backend_exe.is_file():
            raise FileNotFoundError(
                f"已指定 --skip-backend，但未找到内置后端可执行文件: {backend_exe}"
            )
    else:
        backend_cmd = build_backend_step_command(
            python_exe,
            onefile_backend=args.onefile_backend,
            clean=args.clean,
        )
        print("  依赖策略: 始终排除 torch/sentence_transformers 等超大非必需包（防 NSIS 2GB 上限）")
        if args.dry_run:
            print(f"  [dry-run] 将执行: {format_cmd(backend_cmd)}")
        else:
            _run_checked(backend_cmd, cwd=REPO_ROOT, step="Step 2/5")

    # ===== Step 3: 内置后端真实启动冒烟测试 =====
    print("\n[Step 3/5] 内置后端真实启动冒烟测试 (SQLite)")
    if args.skip_smoke_test:
        print("  已启用 --skip-smoke-test，跳过后端冒烟测试")
    elif args.dry_run:
        print(
            f"  [dry-run] 将选取本机随机空闲端口与临时隔离 userData 目录，启动 {backend_exe}\n"
            "  [dry-run] 注入 BMP_DB_TYPE=sqlite 及 BMP_DATA_DIR 临时数据目录，轮询 GET /api/health\n"
            "  [dry-run] 校验 status=='ok' && db_type=='sqlite' && db_ready==True 后清理进程树与临时目录"
        )
    else:
        smoke_result = smoke_test_backend(backend_exe, timeout=args.smoke_timeout)
        health = smoke_result["health"]
        print(
            f"  [OK] 后端冒烟测试通过 ({smoke_result['url']}): "
            f"status={health.get('status')}, db_type={health.get('db_type')}, db_ready={health.get('db_ready')}"
        )

    # ===== Step 4: 编译前端 + Electron 安装包 =====
    print("\n[Step 4/5] 编译前端 + 构建 Electron 安装包")
    frontend_cmd, eb_cmd = build_electron_step_commands(dir_only=args.dir_only, desktop_dir=DESKTOP_DIR)
    eb_env = os.environ.copy()
    eb_env.setdefault("CSC_IDENTITY_AUTO_DISCOVERY", "false")

    if args.dry_run:
        if args.clean:
            print(f"  [dry-run] 将清理输出目录: {DESKTOP_RELEASE_DIR}")
        print(f"  [dry-run] 工作目录: {DESKTOP_DIR}")
        print(f"  [dry-run] 环境变量: CSC_IDENTITY_AUTO_DISCOVERY={eb_env['CSC_IDENTITY_AUTO_DISCOVERY']}")
        print(f"  [dry-run] 将执行前端编译: {format_cmd(frontend_cmd)}")
        print(f"  [dry-run] 将执行桌面封包: {format_cmd(eb_cmd)}")
    else:
        if args.clean and DESKTOP_RELEASE_DIR.exists():
            print(f"  清理历史输出目录: {DESKTOP_RELEASE_DIR}")
            shutil.rmtree(DESKTOP_RELEASE_DIR)
        _run_checked(frontend_cmd, cwd=DESKTOP_DIR, step="Step 4/5 (前端)")
        _run_checked(eb_cmd, cwd=DESKTOP_DIR, env=eb_env, step="Step 4/5 (Electron)")

    # ===== Step 5: 产物清单打印 =====
    print("\n[Step 5/5] 产物清单")
    if args.dry_run:
        target_desc = unpacked_example if args.dir_only else installer_example
        print(f"  [dry-run] 实际构建完成后将扫描 {DESKTOP_RELEASE_DIR}，输出 {target_desc} 的绝对路径与体积 (MB)")
        return 0

    artifacts = collect_release_artifacts(DESKTOP_RELEASE_DIR)
    if not artifacts:
        print(f"  警告: 未在 {DESKTOP_RELEASE_DIR} 中发现预期安装包或 unpacked 目录", file=sys.stderr)
        return 1

    print(f"  输出目录: {DESKTOP_RELEASE_DIR}")
    for item in artifacts:
        kind_label = "安装包" if item["kind"] == "installer" else "免安装目录"
        print(f"  - [{kind_label}] {item['path']}  ({item['size_mb']:.2f} MB)")

    return 0


def main(argv: list[str] | None = None) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
            sys.stderr.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

    args = parse_args(argv)
    try:
        return run_build(args)
    except KeyboardInterrupt:
        print("\n构建已由用户中断。", file=sys.stderr)
        return 130
    except Exception as exc:
        print(f"\n[错误] 单机安装包构建失败: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
