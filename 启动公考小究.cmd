@echo off
setlocal
set "APP="
for %%F in ("%~dp0gongkao-app\release\win-unpacked\*.exe") do set "APP=%%~fF"
if not defined APP (
  echo [GongKao Xiaojiu] Packaged app not found under gongkao-app\release\win-unpacked.
  echo Run: cd gongkao-app ^&^& npm run package
  pause
  exit /b 1
)
if not exist "%~dp0gongkao-app\release\win-unpacked\ffmpeg.dll" (
  echo [GongKao Xiaojiu] win-unpacked is incomplete: ffmpeg.dll is missing.
  echo This folder is a leftover from an interrupted package build.
  echo Install the setup: gongkao-app\release\*-0.6.0-*-setup.exe
  echo Or rebuild: cd gongkao-app ^&^& npm run package
  pause
  exit /b 1
)
start "" "%APP%" --no-sandbox --disable-gpu --disable-breakpad
