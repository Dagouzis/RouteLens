@echo off
chcp 65001 >nul
title MemoryPanel - MCP 共享记忆库可视化面板
cd /d "%~dp0"

where python >nul 2>&1
if %errorlevel%==0 (
    python server.py %*
    goto :done
)

where py >nul 2>&1
if %errorlevel%==0 (
    py -3 server.py %*
    goto :done
)

echo [错误] 未检测到 Python 3，请先安装 Python 3 并加入 PATH。
pause
exit /b 1

:done
if %errorlevel% neq 0 (
    echo.
    echo [提示] 服务异常退出，按任意键关闭窗口...
    pause >nul
)
