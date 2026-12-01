@echo off
setlocal
if defined _BIDMASTER_UTF8 goto :utf8_ready
"%SystemRoot%\System32\chcp.com" | "%SystemRoot%\System32\find.exe" "65001" >nul 2>&1
if not errorlevel 1 goto :utf8_ready
"%SystemRoot%\System32\chcp.com" 65001 >nul 2>&1
set "_BIDMASTER_UTF8=1"
"%ComSpec%" /d /c ""%~f0" %*"
exit /b %errorlevel%

:utf8_ready
set "_BIDMASTER_UTF8="
cd /d "%~dp0"

set "NO_PAUSE=0"
call :check_no_pause %*

echo ============================================================
echo   BidMaster Pro 开发端全栈启动（服务端后台 + 桌面客户端）
echo ============================================================
echo.

REM 检查跨平台残留虚拟环境（避免误用从 macOS/Linux 拷贝过来的 .venv）
if exist ".venv\bin\activate" if not exist ".venv\Scripts\python.exe" (
    echo [X] 检测到当前 .venv 为 macOS/Linux 虚拟环境，无法在 Windows 上直接使用
    echo     请先删除 .venv 目录后重新运行本脚本
    if "%NO_PAUSE%"=="0" pause
    exit /b 1
)

REM 检查虚拟环境：已有 .venv 直接复用，不存在才创建（不影响系统 Python 环境）
if exist ".venv\Scripts\python.exe" goto :venv_ready

echo [!] 虚拟环境 .venv 不存在，正在检查 Python 3.12+ 并创建...
set "BASE_PY="
python -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 12) else 1)" >nul 2>&1
if not errorlevel 1 set "BASE_PY=python"
if not defined BASE_PY (
    py -3.12 -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 12) else 1)" >nul 2>&1
    if not errorlevel 1 set "BASE_PY=py -3.12"
)
if not defined BASE_PY (
    py -3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 12) else 1)" >nul 2>&1
    if not errorlevel 1 set "BASE_PY=py -3"
)
if not defined BASE_PY (
    echo [X] 未找到可用的 Python 3.12+ 解释器
    echo     请从 https://www.python.org/downloads/ 安装 Python 3.12+，安装时勾选 "Add python.exe to PATH"
    if "%NO_PAUSE%"=="0" pause
    exit /b 1
)
%BASE_PY% -m venv .venv
if errorlevel 1 (
    echo [X] 创建虚拟环境失败
    if "%NO_PAUSE%"=="0" pause
    exit /b 1
)
echo [√] 虚拟环境创建成功

:venv_ready
set "VENV_PY=.venv\Scripts\python.exe"

REM 激活虚拟环境并校验 .venv 内 Python 版本 >= 3.12
if exist ".venv\Scripts\activate.bat" call ".venv\Scripts\activate.bat"
"%VENV_PY%" -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 12) else 1)" >nul 2>&1
if errorlevel 1 (
    echo [X] 当前虚拟环境 .venv 内的 Python 版本低于 3.12 或不可用
    echo     请先删除 .venv 目录并安装 Python 3.12+ 后重新运行本脚本
    if "%NO_PAUSE%"=="0" pause
    exit /b 1
)

REM 检查基础 Python 依赖（仅在 .venv 内检查与安装，包含 SQLite 所需的 aiosqlite）
echo [*] 检查 Python 核心依赖...
"%VENV_PY%" -c "import fastapi, uvicorn, sqlalchemy, pydantic, litellm, aiosqlite" >nul 2>&1
if not errorlevel 1 goto :deps_ready

echo [!] 依赖未完整安装，正在安装到 .venv...
"%VENV_PY%" -m pip --version >nul 2>&1
if not errorlevel 1 (
    "%VENV_PY%" -m pip install -e .
    if errorlevel 1 (
        echo [X] 依赖安装失败
        if "%NO_PAUSE%"=="0" pause
        exit /b 1
    )
    goto :deps_ready
)

where uv >nul 2>&1
if not errorlevel 1 (
    uv pip install --python "%VENV_PY%" -e .
    if errorlevel 1 (
        echo [X] 依赖安装失败
        if "%NO_PAUSE%"=="0" pause
        exit /b 1
    )
    goto :deps_ready
)

echo [X] 当前虚拟环境 .venv 缺少 pip，请先删除 .venv 目录后重新运行
if "%NO_PAUSE%"=="0" pause
exit /b 1

:deps_ready
echo [√] Python 核心依赖已安装

REM 本地单机开发使用内置默认配置，不强制从 .env.example 创建 .env
echo.
"%VENV_PY%" start.py %*
set "EXIT_CODE=%errorlevel%"

if not "%EXIT_CODE%"=="0" (
    echo.
    echo [X] 启动脚本异常退出（错误码: %EXIT_CODE%）
    if "%NO_PAUSE%"=="0" pause
)

exit /b %EXIT_CODE%

:check_no_pause
if "%~1"=="" goto :eof
if /I "%~1"=="--no-pause" set "NO_PAUSE=1"
shift
goto :check_no_pause
