/**
 * tools/launch-app.ps1 — 启动打包后的应用（供人工在有桌面环境使用）。
 * 用法：powershell -File tools/launch-app.ps1
 */
$ErrorActionPreference = 'Stop'
$exe = Join-Path $PSScriptRoot '..\gongkao-app\release\win-unpacked\公考小究.exe'
$exe = (Resolve-Path $exe).Path

# 关键：清掉 ELECTRON_RUN_AS_NODE（Harness 自身需要，会继承给子进程让 Electron 跑成纯 Node）
if (Test-Path Env:\ELECTRON_RUN_AS_NODE) { Remove-Item Env:\ELECTRON_RUN_AS_NODE }

# 可选：开 CDP 便于自动化点击验证
if (-not (Test-Path Env:\GONGKAO_DEBUG_PORT)) { $env:GONGKAO_DEBUG_PORT = '9333' }

Write-Host "[launch] exe = $exe"
Write-Host "[launch] GONGKAO_DEBUG_PORT = $env:GONGKAO_DEBUG_PORT"
Write-Host "[launch] 启动中…（若窗口正常打开，可访问 http://127.0.0.1:$env:GONGKAO_DEBUG_PORT/json/list 查看）"

$p = Start-Process -FilePath $exe -PassThru
Write-Host "[launch] pid = $($p.Id)"
Start-Sleep -Seconds 3
if ($p.HasExited) {
  Write-Host "[launch] 进程已退出，退出码 = $($p.ExitCode)" -ForegroundColor Red
} else {
  Write-Host "[launch] 进程运行中 ✓" -ForegroundColor Green
  Write-Host "[launch] 提示：关闭应用窗口即可退出；也可 Stop-Process -Id $($p.Id)"
}
