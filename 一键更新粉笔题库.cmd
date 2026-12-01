@echo off
setlocal
chcp 65001 >nul
title Fenbi Tiku Update
cd /d "%~dp0gongkao-app"
echo ============================================================
echo  Fenbi tiku one-click update (xingce + shenlun)
echo  It reuses the Edge window you already opened and logged in.
echo  Do NOT close or restart Edge while it runs.
echo ============================================================
echo.
call npm run fenbi:update
set "CODE=%ERRORLEVEL%"
echo.
if "%CODE%"=="0" (
  echo Update finished successfully.
) else (
  echo Update finished with code %CODE%. Check the log shown above.
)
echo.
echo Latest log folder: %~dp0.cache\fenbi-update
echo Docs: %~dp0docs\FENBI_UPDATE.md
echo.
pause
exit /b %CODE%
