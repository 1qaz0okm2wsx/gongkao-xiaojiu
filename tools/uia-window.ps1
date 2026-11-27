# tools/uia-window.ps1 — 读取指定 Edge 窗口的完整可见文本（只读）。
# 可通过标题匹配定位「新开的 API 标签页」，不依赖当前活动窗口。
# 用法：powershell -ExecutionPolicy Bypass -File tools/uia-window.ps1 -Match "tiku.fenbi.com" -Out file.txt [-Shot png]
param(
  [string]$Match = '',
  [string]$Out = '',
  [string]$Shot = '',
  [string]$Click = '',
  [int]$N = 1,
  [int]$WaitMs = 3000
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Drawing
$A = [System.Windows.Automation.AutomationElement]
$TS = [System.Windows.Automation.TreeScope]
$CT = [System.Windows.Automation.ControlType]

$sig = @'
using System;
using System.Runtime.InteropServices;
public static class UiaWinRead {
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
}
'@
Add-Type -TypeDefinition $sig

$pids = @(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -notmatch '--type=' } | ForEach-Object { $_.ProcessId })
$tops = @($A::RootElement.FindAll($TS::Children, [System.Windows.Automation.Condition]::TrueCondition) | Where-Object { $pids -contains $_.Current.ProcessId -and $_.Current.Name -like ('*' + $Match + '*') })
if ($tops.Count -eq 0) { throw "no Edge window matching '$Match'" }
$top = $tops[0]

function Get-Address($topEl) {
  try {
    $edits = $topEl.FindAll($TS::Descendants, (New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, $CT::Edit)))
    foreach ($ed in $edits) {
      if ($ed.Current.Name -match 'address|search|地址|搜索') {
        $vp = $ed.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
        return $vp.Current.Value
      }
    }
  } catch {}
  return ''
}

if ($Click -ne '') {
  $all = $top.FindAll($TS::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  $textCond = New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, $CT::Text)
  $matches = New-Object System.Collections.Generic.List[object]
  foreach ($e in $all) {
    $pat = $null
    if (-not $e.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pat)) { continue }
    $label = $e.Current.Name
    if ($label -eq '' -or $label.Length -lt 60) {
      $parts = @()
      $kids = $e.FindAll($TS::Children, $textCond)
      foreach ($k in $kids) { if ($k.Current.Name -ne '') { $parts += $k.Current.Name } }
      if ($parts.Count -gt 0) { $label = ($label + ' ' + ($parts -join ' ')).Trim() }
    }
    if ($label -like ('*' + $Click + '*')) {
      $matches.Add([pscustomobject]@{ El = $e; Label = $label })
    }
  }
  if ($matches.Count -eq 0) { throw "no invokable matching '$Click'" }
  if ($N -gt $matches.Count) { throw "only $($matches.Count) matches for '$Click'" }
  $target = $matches[$N - 1]
  $sip = $null
  if ($target.El.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$sip)) { try { $sip.ScrollIntoView() } catch {} }
  $target.El.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
  Write-Host ("[uia-window] clicked: " + $target.Label)
  Start-Sleep -Milliseconds $WaitMs
}

$doc = $null
$docs = $top.FindAll($TS::Descendants, (New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, $CT::Document)))
foreach ($d in $docs) { if (-not $d.Current.IsOffscreen -and $d.Current.BoundingRectangle.Height -gt 0) { $doc = $d; break } }
if ($null -eq $doc -and $docs.Count -gt 0) { $doc = $docs[0] }
if ($null -eq $doc) { throw 'no document in matched window' }

$text = ''
$tp = $null
if ($doc.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$tp)) {
  $text = $tp.DocumentRange.GetText(-1)
} else {
  $segs = New-Object System.Collections.Generic.List[string]
  $texts = $doc.FindAll($TS::Descendants, (New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, $CT::Text)))
  foreach ($t in $texts) { if ($t.Current.Name -ne '') { $segs.Add($t.Current.Name) } }
  $text = ($segs -join "`r`n")
}
if ($Out -ne '') {
  $dir = Split-Path -Parent $Out
  if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  [System.IO.File]::WriteAllText($Out, $text, (New-Object System.Text.UTF8Encoding($false)))
}
if ($Shot -ne '') {
  try {
    $hwnd = [IntPtr]$top.Current.NativeWindowHandle
    $r = New-Object UiaWinRead+RECT
    [void][UiaWinRead]::GetWindowRect($hwnd, [ref]$r)
    $bmp = New-Object System.Drawing.Bitmap ($r.Right - $r.Left), ($r.Bottom - $r.Top)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $hdc = $g.GetHdc()
    [void][UiaWinRead]::PrintWindow($hwnd, $hdc, 2)
    $g.ReleaseHdc($hdc); $g.Dispose()
    $bmp.Save($Shot, [System.Drawing.Imaging.ImageFormat]::Png); $bmp.Dispose()
  } catch {}
}
Write-Host ("[uia-window] url=" + (Get-Address $top) + " name=" + $top.Current.Name + " chars=" + $text.Length + " -> " + $Out)
