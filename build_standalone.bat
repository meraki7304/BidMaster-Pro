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

REM 检查并初始化虚拟环境
if not exist "venv\Scripts\python.exe" (
    echo [!] 未检测到 venv 虚拟环境，正在创建...
    python -m venv venv
    if errorlevel 1 (
        echo [X] 创建虚拟环境失败，请确认已安装 Python 3.12+ 并加入 PATH
        set "EXIT_CODE=1"
        goto :finish
    )
    echo [OK] 虚拟环境创建完成
)

REM 激活虚拟环境
if exist "venv\Scripts\activate.bat" (
    call "venv\Scripts\activate.bat"
)

REM 检查核心运行依赖与图标生成依赖
echo [*] 检查 Python 基础依赖...
"venv\Scripts\python.exe" -c "import fastapi, uvicorn, sqlalchemy, aiosqlite, PIL" >nul 2>&1
if errorlevel 1 (
    echo [!] 基础依赖未安装，正在执行 pip install -e . ...
    "venv\Scripts\python.exe" -m pip install -e .
    if errorlevel 1 (
        echo [X] Python 基础依赖安装失败
        set "EXIT_CODE=1"
        goto :finish
    )
)
echo [OK] Python 基础依赖就绪
echo.

REM 启动跨平台一键构建总控脚本
"venv\Scripts\python.exe" scripts\build_standalone.py%PY_ARGS%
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
