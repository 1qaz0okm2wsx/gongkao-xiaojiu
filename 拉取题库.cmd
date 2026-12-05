@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo 未找到 Node.js。请先安装 Node.js 18 或更高版本。
  pause
  exit /b 1
)

if not exist "gongkao-app\node_modules\7zip-bin" (
  echo 首次使用需要先安装依赖：
  echo   cd gongkao-app
  echo   npm install
  echo.
  pause
  exit /b 1
)

node "%~dp0tools\fetch-question-bank.mjs" %*
set "EXITCODE=%ERRORLEVEL%"
echo.
if not "%EXITCODE%"=="0" (
  echo 拉取失败，退出码 %EXITCODE%。
) else (
  echo 拉取完成。
)
pause
exit /b %EXITCODE%
