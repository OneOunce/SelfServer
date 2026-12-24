@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion
cd /d "%~dp0"

rem 逐个验证 PATH 中的 pythonw 能否加载 GUI 依赖，取第一个可用的（无黑框）。
rem 旧写法直接取 where pythonw 的第一个：若它是 Python 3.13+ 且没装 legacy-cgi，
rem server.py 的 import cgi 会失败，main.py 误判为 tkinter 不可用而回退 CLI，
rem pythonw 又没有控制台，表现就是「双击 bat 什么都没发生」。
set "PYW="
for /f "delims=" %%P in ('where pythonw 2^>nul') do (
    if not defined PYW (
        set "PYEXE=%%~dpPpython.exe"
        if exist "!PYEXE!" (
            "!PYEXE!" -c "import gui" >nul 2>&1
            if !errorlevel! equ 0 set "PYW=%%P"
        )
    )
)
if defined PYW (
    start "" /b "!PYW!" "main.py"
    goto :done
)

rem 没有可用的 pythonw 时，沿用旧的 python.exe 回退路径（带控制台）
set "PY="
for /f "delims=" %%P in ('where python 2^>nul') do (
    if not defined PY (
        "%%P" -c "import gui" >nul 2>&1
        if !errorlevel! equ 0 set "PY=%%P"
    )
)
if defined PY (
    start "" /b "!PY!" "main.py"
    goto :done
)

echo [错误] 未找到能运行 GUI 的 Python 环境。
echo 需要 tkinter；Python 3.13+ 还需要 legacy-cgi（pip install legacy-cgi）。
pause

:done
endlocal
exit /b 0
