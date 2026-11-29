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

REM 检查虚拟环境
if not exist "venv\Scripts\activate.bat" (
    echo [!] 虚拟环境不存在，正在创建...
    python -m venv venv
    if errorlevel 1 (
        echo [X] 创建虚拟环境失败
        if "%NO_PAUSE%"=="0" pause
        exit /b 1
    )
    echo [√] 虚拟环境创建成功
)

REM 激活虚拟环境
call venv\Scripts\activate.bat

REM 检查基础 Python 依赖（包含 SQLite 所需的 aiosqlite）
echo [*] 检查 Python 核心依赖...
python -c "import fastapi, uvicorn, sqlalchemy, pydantic, litellm, aiosqlite" >nul 2>&1
if errorlevel 1 (
    echo [!] 依赖未完整安装，正在安装...
    pip install -e .
    if errorlevel 1 (
        echo [X] 依赖安装失败
        if "%NO_PAUSE%"=="0" pause
        exit /b 1
    )
)
echo [√] Python 核心依赖已安装

REM 检查 .env 文件（仅缺失时从模板初始化，不覆盖已有配置）
if not exist ".env" (
    if exist ".env.example" (
        echo [!] .env 文件不存在，正在从 .env.example 创建...
        copy .env.example .env >nul
        echo [√] 已创建 .env 文件（默认启用 SQLite 单机模式）
        echo [!] 请按需编辑 .env 文件填写 API Key
    ) else (
        echo [!] 未找到 .env 与 .env.example，将继续由启动脚本处理
    )
)

echo.
python start.py %*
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
