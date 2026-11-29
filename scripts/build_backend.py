#!/usr/bin/env python3
"""
BidMaster Pro 单机桌面版后端打包脚本（PyInstaller）。

将 FastAPI 后端服务（services.main:app）及其核心依赖、templates、skills
打包为独立可执行程序，输出到 packages/desktop/backend-dist/，供 Electron
单机安装包（electron:build:standalone）通过 extraResources 打包至 resources/backend/。

用法示例:
    python scripts/build_backend.py --help
    python scripts/build_backend.py --dry-run
    python scripts/build_backend.py --clean
    python scripts/build_backend.py --onefile
"""

from __future__ import annotations

import argparse
import importlib.util
import os
import shutil
import subprocess
import sys
import textwrap
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_OUTPUT_DIR = REPO_ROOT / "packages" / "desktop" / "backend-dist"
DEFAULT_BUILD_DIR = REPO_ROOT / "build" / "pyinstaller-backend"
DEFAULT_NAME = "bidmaster-server"
NSIS_SIZE_WARN_MB = 1800.0

# 始终排除的超大/开发测试期非必需模块，防止旧 venv 中已安装的 torch/sentence_transformers 等
# 被误打入单机安装包并触发 Windows NSIS 2GB 封包上限
DEFAULT_EXCLUDE_MODULES: list[str] = [
    "torch",
    "torchvision",
    "torchaudio",
    "triton",
    "sentence_transformers",
    "transformers",
    "scipy",
    "matplotlib",
    "pytest",
    "IPython",
    "notebook",
]

HIDDEN_IMPORTS: list[str] = [
    # 应用入口、安全模块与路由
    "core.security",
    "core.agent_framework.pipeline_templates",
    "services.main",
    "services.interpret.persistence",
    "services.generate.persistence",
    "services.check.persistence",
    "services.check.check_registry",
    "services.news.skills.notification_skill",
    "services.agents.final_check_agent",
    # 数据库驱动与 SQLAlchemy 异步支持（SQLite 单机默认 + PostgreSQL 团队服务端）
    "aiosqlite",
    "sqlite3",
    "asyncpg",
    "sqlalchemy.dialects.sqlite",
    "sqlalchemy.dialects.sqlite.aiosqlite",
    "sqlalchemy.dialects.postgresql",
    "sqlalchemy.dialects.postgresql.asyncpg",
    "sqlalchemy.ext.asyncio",
    # Uvicorn 运行时动态加载模块
    "uvicorn",
    "uvicorn.logging",
    "uvicorn.loops",
    "uvicorn.loops.auto",
    "uvicorn.protocols",
    "uvicorn.protocols.http",
    "uvicorn.protocols.http.auto",
    "uvicorn.protocols.http.h11_impl",
    "uvicorn.protocols.websockets",
    "uvicorn.protocols.websockets.auto",
    "uvicorn.lifespan",
    "uvicorn.lifespan.on",
    # FastAPI / Pydantic / 配置
    "fastapi",
    "starlette",
    "pydantic",
    "pydantic_settings",
    "dotenv",
    "multipart",
    "python_multipart",
    # LLM 网关、Agent 编排与本地 RAG / 向量库
    "litellm",
    "openai",
    "tiktoken",
    "tiktoken_ext",
    "tiktoken_ext.openai_public",
    "langgraph",
    "langchain_core",
    "chromadb",
    "chromadb.telemetry.product.posthog",
    "chromadb.api.rust",
    "chromadb.db.impl.sqlite",
    "chromadb.segment.impl.manager.local",
    "chromadb.segment.impl.metadata.sqlite",
    "chromadb.segment.impl.vector.local_persistent_hnsw",
    "onnxruntime",
    "numpy",
    # 文档解析、排版导出与通用工具库
    "httpx",
    "tenacity",
    "yaml",
    "jinja2",
    "docx",
    "pdfplumber",
    "fitz",
    "pymupdf",
    "mammoth",
    "chardet",
    "bs4",
    "openpyxl",
    "jieba",
    "PIL",
    "loguru",
    "weasyprint",
    "mcp",
    "mcp.server.mcpserver",
    "fastmcp",
    "apprise",
]

COLLECT_SUBMODULES: list[str] = [
    "core",
    "services",
    "chromadb",
    "tiktoken_ext",
    "onnxruntime",
]

COLLECT_DATA: list[str] = [
    "litellm",
    "chromadb",
    "tiktoken_ext",
    "jieba",
    "docx",
    "onnxruntime",
]

COLLECT_BINARIES: list[str] = [
    "onnxruntime",
]

COPY_METADATA: list[str] = [
    "litellm",
    "chromadb",
    "langgraph",
    "langchain-core",
    "onnxruntime",
]

DATA_DIRS: list[tuple[str, str]] = [
    ("templates", "templates"),
    ("skills", "skills"),
]

ENTRY_SCRIPT_SOURCE = textwrap.dedent(
    '''\
    """PyInstaller 冻结入口：直接启动 BidMaster Pro FastAPI 服务。"""

    from __future__ import annotations

    import argparse
    import multiprocessing
    import os
    import sys
    from pathlib import Path


    def main() -> None:
        multiprocessing.freeze_support()

        if getattr(sys, "frozen", False):
            meipass = getattr(sys, "_MEIPASS", None)
            if meipass and meipass not in sys.path:
                sys.path.insert(0, meipass)
            exe_dir = str(Path(sys.executable).resolve().parent)
            if exe_dir not in sys.path:
                sys.path.insert(0, exe_dir)

        parser = argparse.ArgumentParser(description="BidMaster Pro 内置本地后端服务")
        parser.add_argument("--host", default=os.getenv("BMP_HOST", "127.0.0.1"))
        parser.add_argument("--port", type=int, default=int(os.getenv("BMP_PORT", "8000")))
        parser.add_argument("--log-level", default=os.getenv("BMP_LOG_LEVEL", "info"))
        args, _ = parser.parse_known_args()

        import uvicorn
        from services.main import app

        uvicorn.run(
            app,
            host=args.host,
            port=args.port,
            log_level=args.log_level,
        )


    if __name__ == "__main__":
        main()
    '''
)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="build_backend.py",
        description="使用 PyInstaller 打包 BidMaster Pro FastAPI 单机后端至 packages/desktop/backend-dist/。",
    )
    parser.add_argument(
        "--output-dir",
        type=Path,
        default=DEFAULT_OUTPUT_DIR,
        help=f"最终产物输出目录（默认: {DEFAULT_OUTPUT_DIR}）",
    )
    parser.add_argument(
        "--build-dir",
        type=Path,
        default=DEFAULT_BUILD_DIR,
        help=f"PyInstaller 中间工作目录（默认: {DEFAULT_BUILD_DIR}）",
    )
    parser.add_argument(
        "--name",
        default=DEFAULT_NAME,
        help=f"生成的可执行文件名称（默认: {DEFAULT_NAME}）",
    )
    parser.add_argument(
        "--onefile",
        action="store_true",
        help="打包为单文件可执行程序（默认使用启动更快的 onedir 目录模式）",
    )
    parser.add_argument(
        "--clean",
        action="store_true",
        help="打包前清理历史构建目录与输出目录",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="仅打印将要执行的 PyInstaller 命令，不实际执行打包",
    )
    return parser.parse_args(argv)


def resolve_excluded_modules() -> list[str]:
    """返回传给 PyInstaller --exclude-module 的模块列表。"""
    return list(DEFAULT_EXCLUDE_MODULES)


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


def build_pyinstaller_command(
    *,
    entry_script: Path,
    dist_dir: Path,
    work_dir: Path,
    spec_dir: Path,
    name: str,
    onefile: bool,
    clean: bool,
    python_executable: str | None = None,
) -> list[str]:
    cmd: list[str] = [
        python_executable or sys.executable,
        "-m",
        "PyInstaller",
        "--noconfirm",
        "--name",
        name,
        "--distpath",
        str(dist_dir),
        "--workpath",
        str(work_dir),
        "--specpath",
        str(spec_dir),
        "--paths",
        str(REPO_ROOT),
        "--onefile" if onefile else "--onedir",
    ]
    if clean:
        cmd.append("--clean")

    for mod in resolve_excluded_modules():
        cmd.extend(["--exclude-module", mod])

    for pkg in COLLECT_SUBMODULES:
        cmd.extend(["--collect-submodules", pkg])

    for pkg in COLLECT_DATA:
        cmd.extend(["--collect-data", pkg])

    for pkg in COLLECT_BINARIES:
        cmd.extend(["--collect-binaries", pkg])

    for dist_name in COPY_METADATA:
        cmd.extend(["--copy-metadata", dist_name])

    for hidden in HIDDEN_IMPORTS:
        cmd.extend(["--hidden-import", hidden])

    for src_rel, dest_rel in DATA_DIRS:
        src_path = REPO_ROOT / src_rel
        if src_path.exists():
            cmd.extend(["--add-data", f"{src_path}{os.pathsep}{dest_rel}"])

    cmd.append(str(entry_script))
    return cmd


def sync_onedir_output(source_dir: Path, target_dir: Path) -> None:
    """将 onedir 目录内容平铺到 backend-dist/，保证 bidmaster-server(.exe) 位于顶层。"""
    if target_dir.exists():
        shutil.rmtree(target_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    for item in source_dir.iterdir():
        dest = target_dir / item.name
        if item.is_dir():
            shutil.copytree(item, dest)
        else:
            shutil.copy2(item, dest)


def main(argv: list[str] | None = None) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
            sys.stderr.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

    args = parse_args(argv)
    output_dir: Path = args.output_dir.resolve()
    build_dir: Path = args.build_dir.resolve()
    work_dir = build_dir / "work"
    spec_dir = build_dir / "spec"
    staging_dist_dir = output_dir if args.onefile else build_dir / "dist"
    entry_script = build_dir / "_bidmaster_server_entry.py"
    excluded_modules = resolve_excluded_modules()

    cmd = build_pyinstaller_command(
        entry_script=entry_script,
        dist_dir=staging_dist_dir,
        work_dir=work_dir,
        spec_dir=spec_dir,
        name=args.name,
        onefile=args.onefile,
        clean=args.clean,
    )

    if args.dry_run:
        print("[dry-run] 将执行以下 PyInstaller 命令:")
        print(" ".join(f'"{part}"' if " " in part else part for part in cmd))
        print(f"[dry-run] 排除模块 ({len(excluded_modules)}): {', '.join(excluded_modules)}")
        print(f"[dry-run] 最终输出目录: {output_dir}")
        return 0

    if importlib.util.find_spec("PyInstaller") is None:
        print(
            "错误: 当前 Python 环境未安装 PyInstaller。\n"
            f"请先执行: {sys.executable} -m pip install pyinstaller",
            file=sys.stderr,
        )
        return 1

    if args.clean:
        for path_to_clean in (build_dir, output_dir):
            if path_to_clean.exists():
                shutil.rmtree(path_to_clean)

    build_dir.mkdir(parents=True, exist_ok=True)
    output_dir.mkdir(parents=True, exist_ok=True)
    entry_script.write_text(ENTRY_SCRIPT_SOURCE, encoding="utf-8")

    print(f"[build_backend] 仓库根目录: {REPO_ROOT}")
    print(f"[build_backend] 打包模式: {'onefile' if args.onefile else 'onedir'}")
    print(f"[build_backend] 排除模块 ({len(excluded_modules)}): {', '.join(excluded_modules)}")
    print(f"[build_backend] 目标目录: {output_dir}")

    result = subprocess.run(cmd, cwd=REPO_ROOT)
    if result.returncode != 0:
        print(f"错误: PyInstaller 打包失败（退出码 {result.returncode}）", file=sys.stderr)
        return result.returncode

    if not args.onefile:
        onedir_bundle = staging_dist_dir / args.name
        if not onedir_bundle.exists():
            print(f"错误: 未找到打包输出目录 {onedir_bundle}", file=sys.stderr)
            return 1
        sync_onedir_output(onedir_bundle, output_dir)

    exe_name = f"{args.name}.exe" if sys.platform == "win32" else args.name
    final_exe = output_dir / exe_name
    if not final_exe.exists():
        print(f"警告: 打包完成但未在 {final_exe} 找到预期可执行文件", file=sys.stderr)
        return 1

    total_size_mb = compute_path_size_bytes(output_dir) / (1024 * 1024)
    print(f"[build_backend] 打包完成: {final_exe} (总大小: {total_size_mb:.1f} MB)")
    if total_size_mb >= NSIS_SIZE_WARN_MB:
        print(
            f"[build_backend] 警告: 后端产物体积已达 {total_size_mb:.1f} MB，接近 Windows NSIS 2GB 单包上限！\n"
            "  建议使用免安装目录模式（--dir-only / electron:build:standalone:dir）。",
            file=sys.stderr,
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
