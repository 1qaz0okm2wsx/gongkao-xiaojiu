# Screenshot-only helper for the USER'S already-open Edge window.
# NEVER closes / restarts Edge, NEVER moves the mouse, NEVER sends keystrokes.
# Usage: powershell -ExecutionPolicy Bypass -File tools\edge-live.ps1 shot <out.png>
#        (if Edge is minimized it is restored without activation just for the capture, then re-minimized)
param(
  [Parameter(Position=0)] [string]$Action = 'shot',
  [Parameter(Position=1)] [string]$Arg = ''
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$sig = @'
using System;
using System.Runtime.InteropServices;
public static class WinEdgeShot {
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int cmd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
}
'@
Add-Type -TypeDefinition $sig

if ($Action -ne 'shot') { throw 'only the "shot" action is allowed (user policy: never drive/close their Edge)' }
if (-not $Arg) { throw 'need <out.png>' }

$procs = Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -notmatch '--type=' -and $_.CommandLine -notmatch 'remote-debugging-port' }
$pids = @($procs | ForEach-Object { $_.ProcessId })
$wins = Get-Process msedge -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and ($pids -contains $_.Id) }
if (-not $wins -or $wins.Count -eq 0) { throw 'no user Edge window found' }
$edge = $wins[0]
$hwnd = $edge.MainWindowHandle
Write-Host ("[edge-live] window pid=" + $edge.Id + " title=" + $edge.MainWindowTitle)

$wasMin = [WinEdgeShot]::IsIconic($hwnd)
if ($wasMin) { [void][WinEdgeShot]::ShowWindow($hwnd, 4); Start-Sleep -Milliseconds 1200 }   # SW_SHOWNOACTIVATE
try {
  $r = New-Object WinEdgeShot+RECT
  [void][WinEdgeShot]::GetWindowRect($hwnd, [ref]$r)
  $w = $r.Right - $r.Left; $h = $r.Bottom - $r.Top
  if ($w -le 0 -or $h -le 0) { throw 'bad window rect' }
  $bmp = New-Object System.Drawing.Bitmap $w, $h
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $hdc = $g.GetHdc()
  $ok = [WinEdgeShot]::PrintWindow($hwnd, $hdc, 2)   # 2 = PW_RENDERFULLCONTENT (Chromium/DirectComposition)
  $g.ReleaseHdc($hdc); $g.Dispose()
  if (-not $ok) { Write-Host 'PrintWindow returned false (may still be fine)' }
  $dir = Split-Path -Parent $Arg
  if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  $bmp.Save($Arg, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  Write-Host ("[edge-live] saved " + $Arg + " " + $w + "x" + $h)
} finally {
  if ($wasMin) { [void][WinEdgeShot]::ShowWindow($hwnd, 7) }   # SW_SHOWMINNOACTIVE: put it back as the user left it
}
