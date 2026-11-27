# 项目内隔离环境（dot-source 后生效）：  . .\env.ps1
# 作用：把 npm / Electron / electron-builder 的缓存与下载目录全部指向项目文件夹，
#       不修改系统环境变量、不做全局安装。
# 说明：本文件必须保持 UTF-8 with BOM 编码（Windows PowerShell 5.1 否则会按 GBK 误读）。

$ProjectRoot = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }

$env:npm_config_cache        = Join-Path $ProjectRoot '.cache\npm'
$env:electron_config_cache   = Join-Path $ProjectRoot '.cache\electron'
$env:ELECTRON_CACHE          = Join-Path $ProjectRoot '.cache\electron'
$env:ELECTRON_BUILDER_CACHE  = Join-Path $ProjectRoot '.cache\electron-builder'

# 临时目录也指向项目内：系统 %TEMP% 在受控会话中可能不可写，
# 会导致 esbuild 构建失败、Electron crashpad 初始化失败（进程 0x80000003 退出）。
$env:TEMP                    = Join-Path $ProjectRoot '.cache\tmp'
$env:TMP                     = $env:TEMP

# node-gyp 仅在需要从源码编译原生模块时使用（找不到预编译包时）：
# 指向 AutoClaw 自带的 Python，不依赖系统 Python。
$localAppData = $env:LOCALAPPDATA
if (-not $localAppData -and $env:USERPROFILE) { $localAppData = Join-Path $env:USERPROFILE 'AppData\Local' }
if ($localAppData) {
    $bundledPython = Join-Path $localAppData 'Programs\AutoClaw2\resources\vendor\python\python.exe'
    if (Test-Path $bundledPython) { $env:PYTHON = $bundledPython }
}

# 让 Node 的 HTTPS 下载（npm / prebuild-install / electron / electron-builder）使用 Windows 系统证书库：
# 部分网络环境下 GitHub 的证书链用 Node 内置 CA 校验失败（unable to verify the first certificate）。
$env:NODE_USE_SYSTEM_CA = '1'

Write-Host "[env] npm cache              -> $env:npm_config_cache"
Write-Host "[env] electron cache         -> $env:electron_config_cache"
Write-Host "[env] electron-builder cache -> $env:ELECTRON_BUILDER_CACHE"
