# tools/launch-packaged.ps1 - launch packaged app for real GUI verification (CDP).
# Uses a throwaway DB so the real user data is never touched.
param(
  [string]$Port = '9333',
  [string]$Tag = 'run'
)
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$appDir = Join-Path $PSScriptRoot '..\gongkao-app'
$work = Join-Path $appDir ".cache\gui-verify"
$personal = Join-Path $work "$Tag-personal"
$userData = Join-Path $work "$Tag-userdata"
$tempDir = Join-Path $work "$Tag-temp"
New-Item -ItemType Directory -Force -Path $work | Out-Null
New-Item -ItemType Directory -Force -Path $personal | Out-Null
New-Item -ItemType Directory -Force -Path $userData | Out-Null
New-Item -ItemType Directory -Force -Path $tempDir | Out-Null
$db = Join-Path $work "$Tag.db"
Remove-Item "$db","$db-wal","$db-shm" -ErrorAction SilentlyContinue
foreach ($p in @($db, $personal, $userData, $tempDir)) {
  $full = [System.IO.Path]::GetFullPath($p)
  $root = [System.IO.Path]::GetFullPath($work)
  if (-not $full.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Verification path escaped work dir: $full"
  }
}
$env:GONGKAO_DEBUG_PORT = $Port
$env:GONGKAO_DEBUG_ALLOW_PACKAGED = '1'
$env:GONGKAO_DB_PATH = $db
$env:GONGKAO_PERSONAL_DATA_DIR = $personal
$env:GONGKAO_USER_DATA_DIR = $userData
$env:TEMP = $tempDir
$env:TMP = $tempDir
$env:ELECTRON_ENABLE_LOGGING = '1'
$env:ELECTRON_LOG_FILE = Join-Path $work "$Tag-electron.log"
if (Test-Path Env:\ELECTRON_RUN_AS_NODE) { Remove-Item Env:\ELECTRON_RUN_AS_NODE }
# Locate the unpacked exe by wildcard; keep this script ASCII-only for Windows PowerShell 5.1.
$unpacked = Join-Path $appDir 'release\win-unpacked'
$exe = Get-ChildItem -LiteralPath $unpacked -Filter '*.exe' |
  Where-Object { $_.Name -notlike 'elevate*' -and $_.Name -notlike '*crashpad*' -and $_.Name -notlike '*uninstaller*' } |
  Sort-Object Length -Descending | Select-Object -First 1 -ExpandProperty FullName
# An Electron host (Qoder / DeepSeek Harness / VS Code ...) leaks CHROME_* into child env.
# The child then connects to the HOST crashpad pipe and dies with 0x80000003 before main runs.
Get-ChildItem Env: | Where-Object { $_.Name -like 'CHROME_*' } | ForEach-Object {
  Write-Host "[launch] dropping inherited env: $($_.Name)"
  Remove-Item "Env:$($_.Name)"
}

Write-Host "[launch] exe = $exe"
Write-Host "[launch] db  = $db"
$before = @(Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($appDir, [StringComparison]::OrdinalIgnoreCase) } | Select-Object -ExpandProperty Id)
Write-Host "[launch] existing app pids: $($before -join ',')"
$p = Start-Process -FilePath $exe -WorkingDirectory (Split-Path $exe) -PassThru
Start-Sleep -Seconds 6
$p.Refresh()
if ($p.HasExited) {
  Write-Host "[launch] EXITED code=$($p.ExitCode)"
} else {
  Write-Host "[launch] RUNNING pid=$($p.Id)"
}
try {
  $list = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/list" -TimeoutSec 3
  Write-Host "[launch] CDP targets: $(@($list).Count)"
  foreach ($t in @($list)) { Write-Host "  - $($t.type) | $($t.title) | $($t.url)" }
} catch {
  Write-Host "[launch] CDP not reachable: $($_.Exception.Message)"
}
