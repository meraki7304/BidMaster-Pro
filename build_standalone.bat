@echo off
chcp 65001 >nul
setlocal EnableExtensions
cd /d "%~dp0"

set "NO_PAUSE=0"
set "PY_ARGS="

:parse_args
if "%~1"=="" goto :args_done
if /I "%~1"=="--no-pause" (
    set "NO_PAUSE=1"
    shift
    goto :parse_args
)
set "PY_ARGS=%PY_ARGS% %1"
shift
goto :parse_args

:args_done
echo ========================================================
echo   BidMaster Pro 单机完整安装包一键构建
echo ========================================================
echo.

REM 检查跨平台残留虚拟环境（避免误用从 macOS/Linux 拷贝过来的 .venv）
if exist ".venv\bin\activate" if not exist ".venv\Scripts\python.exe" (
    echo [X] 检测到当前 .venv 为 macOS/Linux 虚拟环境，无法在 Windows 上直接使用
    echo     请先删除 .venv 目录后重新运行本脚本
    set "EXIT_CODE=1"
    goto :finish
)

REM 检查并初始化虚拟环境：已有 .venv 直接复用，不存在才创建（不影响系统 Python 环境）
if exist ".venv\Scripts\python.exe" goto :venv_ready

echo [!] 未检测到 .venv 虚拟环境，正在检查 Python 3.12+ 并创建...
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
    echo     请安装 Python 3.12+ 并勾选 "Add python.exe to PATH" 后重试
    set "EXIT_CODE=1"
    goto :finish
)
%BASE_PY% -m venv .venv
if errorlevel 1 (
    echo [X] 创建虚拟环境失败，请确认已安装 Python 3.12+ 并加入 PATH
    set "EXIT_CODE=1"
    goto :finish
)
echo [OK] 虚拟环境创建完成

:venv_ready
set "VENV_PY=.venv\Scripts\python.exe"

REM 校验虚拟环境 Python 版本 >= 3.12
"%VENV_PY%" -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 12) else 1)" >nul 2>&1
if errorlevel 1 (
    echo [X] 当前 .venv 内的 Python 版本低于 3.12 或不可用，请删除 .venv 目录后重试
    set "EXIT_CODE=1"
    goto :finish
)

REM 激活虚拟环境
if exist ".venv\Scripts\activate.bat" (
    call ".venv\Scripts\activate.bat"
)

REM 检查核心运行依赖与图标生成依赖（仅在 .venv 内检查与安装，不影响系统 Python）
echo [*] 检查 Python 基础依赖...
"%VENV_PY%" -c "import fastapi, uvicorn, sqlalchemy, aiosqlite, PIL" >nul 2>&1
if not errorlevel 1 goto :deps_ready

echo [!] 基础依赖未安装，正在安装到 .venv...
"%VENV_PY%" -m pip --version >nul 2>&1
if not errorlevel 1 (
    "%VENV_PY%" -m pip install -e .
    if errorlevel 1 (
        echo [X] Python 基础依赖安装失败
        set "EXIT_CODE=1"
        goto :finish
    )
    goto :deps_ready
)

where uv >nul 2>&1
if not errorlevel 1 (
    uv pip install --python "%VENV_PY%" -e .
    if errorlevel 1 (
        echo [X] Python 基础依赖安装失败
        set "EXIT_CODE=1"
        goto :finish
    )
    goto :deps_ready
)

echo [X] 当前虚拟环境 .venv 缺少 pip，请删除 .venv 目录后重试
set "EXIT_CODE=1"
goto :finish

:deps_ready
echo [OK] Python 基础依赖就绪
echo.

REM 启动跨平台一键构建总控脚本
"%VENV_PY%" scripts\build_standalone.py%PY_ARGS%
set "EXIT_CODE=%ERRORLEVEL%"

:finish
echo.
if "%EXIT_CODE%"=="0" (
    echo ========================================================
    echo   [OK] 构建流程执行完成
    echo ========================================================
) else (
    echo ========================================================
    echo   [X] 构建失败（退出码: %EXIT_CODE%）
    echo ========================================================
)

if "%NO_PAUSE%"=="0" (
    pause
)
exit /b %EXIT_CODE%
