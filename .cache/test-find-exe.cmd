@echo off
setlocal
set "APP="
for %%F in ("%~dp0..\gongkao-app\release\win-unpacked\*.exe") do set "APP=%%~fF"
echo APP=[%APP%]
if exist "%APP%" (echo EXISTS) else (echo MISSING)
if exist "%~dp0..\gongkao-app\release\win-unpacked\ffmpeg.dll" (echo FFMPEG_OK) else (echo FFMPEG_MISSING)
