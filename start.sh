#!/usr/bin/env bash
set -u

# 解析脚本真实所在目录（兼容软链接及含空格/中文路径）
SCRIPT_PATH="${BASH_SOURCE[0]}"
while [ -L "$SCRIPT_PATH" ]; do
    SCRIPT_DIR="$(cd -P "$(dirname "$SCRIPT_PATH")" && pwd)"
    LINK_TARGET="$(readlink "$SCRIPT_PATH")"
    case "$LINK_TARGET" in
        /*) SCRIPT_PATH="$LINK_TARGET" ;;
        *) SCRIPT_PATH="$SCRIPT_DIR/$LINK_TARGET" ;;
    esac
done
PROJECT_DIR="$(cd -P "$(dirname "$SCRIPT_PATH")" && pwd)"
cd "$PROJECT_DIR" || exit 1

NO_PAUSE=0
for arg in "$@"; do
    arg_lower="$(printf '%s' "$arg" | tr '[:upper:]' '[:lower:]')"
    if [ "$arg_lower" = "--no-pause" ]; then
        NO_PAUSE=1
    fi
done

pause_if_needed() {
    if [ "$NO_PAUSE" -eq 0 ] && [ "${BIDMASTER_PAUSE_ON_ERROR:-0}" = "1" ] && [ -t 0 ]; then
        echo ""
        printf "按回车键关闭窗口..."
        read -r _
    fi
}

append_path_if_missing() {
    local dir="$1"
    if [ -d "$dir" ]; then
        case ":${PATH:-}:" in
            *":$dir:"*) ;;
            *) PATH="${PATH:+$PATH:}$dir" ;;
        esac
    fi
}

# 补齐 macOS 常见工具目录（避免 Finder 双击 .command 或非交互 shell 找不到 Homebrew / Node / Python）
setup_macos_path() {
    local path_candidates=(
        "/opt/homebrew/bin"
        "/opt/homebrew/sbin"
        "/usr/local/bin"
        "$HOME/.local/bin"
        "$HOME/.pyenv/shims"
        "$HOME/.volta/bin"
        "$HOME/.local/share/mise/shims"
        "$HOME/.asdf/shims"
        "$HOME/.local/share/fnm/aliases/default/bin"
        "$HOME/Library/Application Support/fnm/aliases/default/bin"
    )
    local dir
    for dir in "${path_candidates[@]}"; do
        append_path_if_missing "$dir"
    done

    # 若当前 PATH 中仍未找到 node，尝试补充 nvm 安装的默认/最新版本
    if ! command -v node >/dev/null 2>&1; then
        local nvm_dir="${NVM_DIR:-$HOME/.nvm}"
        if [ -d "$nvm_dir/versions/node" ]; then
            local nvm_latest=""
            nvm_latest="$(ls -1 "$nvm_dir/versions/node" 2>/dev/null | sort -V | tail -n 1 || true)"
            if [ -n "$nvm_latest" ] && [ -d "$nvm_dir/versions/node/$nvm_latest/bin" ]; then
                append_path_if_missing "$nvm_dir/versions/node/$nvm_latest/bin"
            fi
        fi
    fi

    export PATH
}

is_python_312_plus() {
    local py="$1"
    [ -n "$py" ] && [ -x "$py" ] || return 1
    "$py" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 12) else 1)' >/dev/null 2>&1
}

find_python() {
    # 1. 优先尊重用户显式指定的 PYTHON_BIN
    if [ -n "${PYTHON_BIN:-}" ]; then
        local explicit_py="$PYTHON_BIN"
        if [ ! -x "$explicit_py" ]; then
            explicit_py="$(command -v "$PYTHON_BIN" 2>/dev/null || true)"
        fi
        if is_python_312_plus "$explicit_py"; then
            printf '%s\n' "$explicit_py"
            return 0
        fi
        return 2
    fi

    # 2. 按当前 PATH 查找满足 >= 3.12 的解释器（跳过 macOS 系统自带 3.9）
    local cmd resolved
    for cmd in python3 python python3.14 python3.13 python3.12; do
        resolved="$(command -v "$cmd" 2>/dev/null || true)"
        if is_python_312_plus "$resolved"; then
            printf '%s\n' "$resolved"
            return 0
        fi
    done

    # 3. 检查 macOS 常见安装路径（Homebrew / ~/.local/bin / pyenv / python.org）
    local abs_candidates=(
        "$HOME/.local/bin/python3"
        "$HOME/.local/bin/python3.14"
        "$HOME/.local/bin/python3.13"
        "$HOME/.local/bin/python3.12"
        "$HOME/.pyenv/shims/python3"
        "/opt/homebrew/bin/python3"
        "/opt/homebrew/bin/python3.14"
        "/opt/homebrew/bin/python3.13"
        "/opt/homebrew/bin/python3.12"
        "/opt/homebrew/opt/python@3.14/bin/python3.14"
        "/opt/homebrew/opt/python@3.13/bin/python3.13"
        "/opt/homebrew/opt/python@3.12/bin/python3.12"
        "/usr/local/bin/python3"
        "/usr/local/bin/python3.14"
        "/usr/local/bin/python3.13"
        "/usr/local/bin/python3.12"
        "/usr/local/opt/python@3.14/bin/python3.14"
        "/usr/local/opt/python@3.13/bin/python3.13"
        "/usr/local/opt/python@3.12/bin/python3.12"
        "/Library/Frameworks/Python.framework/Versions/Current/bin/python3"
        "/Library/Frameworks/Python.framework/Versions/3.14/bin/python3"
        "/Library/Frameworks/Python.framework/Versions/3.13/bin/python3"
        "/Library/Frameworks/Python.framework/Versions/3.12/bin/python3"
    )
    local candidate
    for candidate in "${abs_candidates[@]}"; do
        if is_python_312_plus "$candidate"; then
            printf '%s\n' "$candidate"
            return 0
        fi
    done

    # 4. 兜底检查本地已由 uv 安装的 Python 3.12+（不触发联网下载）
    if command -v uv >/dev/null 2>&1; then
        local uv_py=""
        uv_py="$(uv python find --no-python-downloads '>=3.12' 2>/dev/null || true)"
        if is_python_312_plus "$uv_py"; then
            printf '%s\n' "$uv_py"
            return 0
        fi
    fi

    return 1
}

setup_macos_path

echo "============================================================"
echo "  BidMaster Pro 开发端全栈启动（服务端后台 + 桌面客户端）"
echo "============================================================"
echo ""

# 检查虚拟环境（避免误用从 Windows 拷贝过来的 venv）
if [ -f "venv/Scripts/activate.bat" ] && [ ! -f "venv/bin/activate" ]; then
    echo "[X] 检测到当前 venv 为 Windows 虚拟环境，无法在 macOS 上直接使用"
    echo "    请先执行 rm -rf venv 后重新运行本脚本"
    pause_if_needed
    exit 1
fi

if [ ! -f "venv/bin/activate" ]; then
    echo "[!] 虚拟环境不存在，正在创建..."
    FOUND_PYTHON=""
    FIND_RC=0
    FOUND_PYTHON="$(find_python)" || FIND_RC=$?
    if [ "$FIND_RC" -eq 2 ]; then
        echo "[X] 指定的 PYTHON_BIN 无效或版本低于 3.12: ${PYTHON_BIN:-}"
        pause_if_needed
        exit 1
    elif [ "$FIND_RC" -ne 0 ] || [ -z "$FOUND_PYTHON" ]; then
        echo "[X] 未找到可用的 Python 3.12+ 解释器（macOS 系统自带的 Python 3.9 不满足要求）"
        echo "    建议通过 Homebrew 安装：brew install python@3.12"
        echo "    或安装后通过 PYTHON_BIN=/path/to/python3 ./start.sh 指定解释器"
        pause_if_needed
        exit 1
    fi

    echo "[*] 使用 Python 解释器: $FOUND_PYTHON"
    if ! "$FOUND_PYTHON" -m venv venv; then
        echo "[X] 创建虚拟环境失败"
        pause_if_needed
        exit 1
    fi
    echo "[√] 虚拟环境创建成功"
fi

# 激活虚拟环境
# shellcheck disable=SC1091
source "venv/bin/activate"

if ! is_python_312_plus "$PROJECT_DIR/venv/bin/python"; then
    echo "[X] 当前虚拟环境 venv/bin/python 不可用或版本低于 3.12"
    echo "    请先执行 rm -rf venv 后重新运行本脚本"
    pause_if_needed
    exit 1
fi

# 检查基础 Python 依赖（包含 SQLite 所需的 aiosqlite）
echo "[*] 检查 Python 核心依赖..."
if ! python -c "import fastapi, uvicorn, sqlalchemy, pydantic, litellm, aiosqlite" >/dev/null 2>&1; then
    echo "[!] 依赖未完整安装，正在安装..."
    INSTALL_RC=0
    if python -m pip --version >/dev/null 2>&1; then
        python -m pip install -e . || INSTALL_RC=$?
    elif command -v uv >/dev/null 2>&1; then
        uv pip install --python "$PROJECT_DIR/venv/bin/python" -e . || INSTALL_RC=$?
    else
        echo "[X] 当前虚拟环境缺少 pip，请先执行 rm -rf venv 后重新运行"
        pause_if_needed
        exit 1
    fi
    if [ "$INSTALL_RC" -ne 0 ]; then
        echo "[X] 依赖安装失败"
        pause_if_needed
        exit 1
    fi
fi
echo "[√] Python 核心依赖已安装"

# 本地单机开发使用内置默认配置，不强制从 .env.example 创建 .env
echo ""
EXIT_CODE=0
python start.py "$@" || EXIT_CODE=$?

if [ "$EXIT_CODE" -ne 0 ]; then
    echo ""
    echo "[X] 启动脚本异常退出（错误码: $EXIT_CODE）"
    pause_if_needed
fi

exit "$EXIT_CODE"
