@echo off
setlocal
set "SRC="
for %%F in ("%~dp0*-__VERSION__-*-setup.exe") do set "SRC=%%~fF"
if not defined SRC (
  echo Setup exe not found next to this script.
  pause
  exit /b 1
)
set "DST=%PUBLIC%\gongkao-xiaojiu-setup.exe"
if not defined PUBLIC set "DST=%SystemDrive%\gongkao-xiaojiu-setup.exe"
copy /Y "%SRC%" "%DST%" >nul
if errorlevel 1 (
  echo Copy failed.
  pause
  exit /b 1
)
start "" "%DST%"
endlocal
