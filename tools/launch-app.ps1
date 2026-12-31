# tools/launch-app.ps1 - launch the packaged app for manual desktop verification.
# Usage: powershell -File tools/launch-app.ps1
# ASCII-only + UTF-8 BOM: Windows PowerShell 5.1 must parse the file correctly.
$ErrorActionPreference = 'Stop'
$unpacked = Join-Path $PSScriptRoot '..\gongkao-app\release\win-unpacked'
$exe = Get-ChildItem -LiteralPath $unpacked -Filter '*.exe' |
  Where-Object { $_.Name -notlike 'elevate*' -and $_.Name -notlike '*crashpad*' -and $_.Name -notlike '*uninstaller*' } |
  Sort-Object Length -Descending | Select-Object -First 1 -ExpandProperty FullName
if (-not $exe) { throw "No packaged exe found in $unpacked" }

if (Test-Path Env:\ELECTRON_RUN_AS_NODE) { Remove-Item Env:\ELECTRON_RUN_AS_NODE }
if (-not (Test-Path Env:\GONGKAO_DEBUG_PORT)) { $env:GONGKAO_DEBUG_PORT = '9333' }
$env:GONGKAO_DEBUG_ALLOW_PACKAGED = '1'

Write-Host "[launch] exe = $exe"
Write-Host "[launch] GONGKAO_DEBUG_PORT = $env:GONGKAO_DEBUG_PORT"
Write-Host "[launch] starting; CDP list: http://127.0.0.1:$env:GONGKAO_DEBUG_PORT/json/list"

$p = Start-Process -FilePath $exe -PassThru
Write-Host "[launch] pid = $($p.Id)"
Start-Sleep -Seconds 3
if ($p.HasExited) {
  Write-Host "[launch] process exited, code = $($p.ExitCode)" -ForegroundColor Red
} else {
  Write-Host "[launch] process running OK" -ForegroundColor Green
  Write-Host "[launch] close the app window to exit; or Stop-Process -Id $($p.Id)"
}
