# tools/fenbi-tree-crawl.ps1 - Expand EVERY node of the knowledge-point tree ("????") on the Fenbi tiku home page
# inside the USER'S already-open Edge window and record name + done/total for every node.
# HARD RULES: never closes / restarts Edge, never closes tabs, never moves the mouse, never sends keystrokes,
# and NEVER invokes "???" links - only module titles and expand arrows are invoked.
# Usage: powershell -ExecutionPolicy Bypass -File tools\fenbi-tree-crawl.ps1 -Out <tree.txt> [-Shot <png>] [-MaxExpands 200]
param(
  [string]$Out = '',
  [string]$Shot = '',
  [int]$MaxExpands = 200
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Drawing

$sig = @'
using System;
using System.Runtime.InteropServices;
public static class UiaWin2 {
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int cmd);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
}
'@
Add-Type -TypeDefinition $sig

$AE = [System.Windows.Automation.AutomationElement]
$TS = [System.Windows.Automation.TreeScope]
$CT = [System.Windows.Automation.ControlType]
$textCond = New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $CT::Text)

$procs = Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -notmatch '--type=' -and $_.CommandLine -notmatch 'remote-debugging-port' }
$pids = @($procs | ForEach-Object { $_.ProcessId })
$wins = @(Get-Process msedge -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and ($pids -contains $_.Id) })
if ($wins.Count -eq 0) { throw 'no user Edge window found' }
$proc = $wins[0]
$tops = [System.Windows.Automation.AutomationElement]::RootElement.FindAll($TS::Children, (New-Object System.Windows.Automation.PropertyCondition($AE::ProcessIdProperty, $proc.Id)))
$top = $null
foreach ($t in $tops) { if ($t.Current.Name -like '*Edge*') { $top = $t } }
if ($null -eq $top) { throw 'Edge window element not found' }

function Get-Doc {
  $docs = $top.FindAll($TS::Descendants, (New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $CT::Document)))
  foreach ($d in $docs) { if ($d.Current.BoundingRectangle.Height -gt 0) { return $d } }
  return $docs[0]
}

function Get-Label($el) {
  $parts = @()
  $kids = $el.FindAll($TS::Children, $textCond)
  foreach ($k in $kids) { if ($k.Current.Name -ne '') { $parts += $k.Current.Name } }
  return ($parts -join '|')
}

# Collect ordered anchors: module titles and rows
function Get-Anchors($doc) {
  $all = $doc.FindAll($TS::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  $anchors = New-Object System.Collections.Generic.List[object]
  foreach ($e in $all) {
    $cls = $e.Current.ClassName
    if ($cls -like '*keypoint-tree-title*') { $anchors.Add([pscustomobject]@{ Kind = 'module'; El = $e; Label = (Get-Label $e); X = [int]$e.Current.BoundingRectangle.X }) }
    elseif ($cls -like '*pd-sub-category-item*') {
      $tool = $null
      $desc = $e.FindAll($TS::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
      foreach ($d in $desc) { if ($d.Current.ClassName -like '*expend-tool*') { $tool = $d } }
      # depth from the level-marker class (offscreen elements report invalid coordinates, so never rely on X)
      $lvl = 2
      if ($cls -match 'tiny-pd-sub-category-item(\d+)') { $lvl = 2 + [int]$Matches[1] }
      $anchors.Add([pscustomobject]@{ Kind = 'row'; El = $e; Label = (Get-Label $e); Level = $lvl; Tool = $tool })
    }
  }
  return $anchors
}

$expands = 0
$prevTargets = 999999
for ($round = 0; $round -lt 40; $round++) {
  $doc = Get-Doc
  $anchors = Get-Anchors $doc
  $targets = New-Object System.Collections.Generic.List[object]
  # 1) collapsed modules: a module title with no rows before the next module title
  for ($i = 0; $i -lt $anchors.Count; $i++) {
    $a = $anchors[$i]
    if ($a.Kind -ne 'module') { continue }
    $hasRows = $false
    for ($j = $i + 1; $j -lt $anchors.Count; $j++) {
      if ($anchors[$j].Kind -eq 'module') { break }
      $hasRows = $true
    }
    if (-not $hasRows) { $targets.Add($a.El) }
  }
  # 2) collapsed rows: a row with an expand tool whose next row is not deeper
  for ($i = 0; $i -lt $anchors.Count; $i++) {
    $a = $anchors[$i]
    if ($a.Kind -ne 'row' -or $null -eq $a.Tool) { continue }
    $deeper = $false
    if ($i + 1 -lt $anchors.Count -and $anchors[$i + 1].Kind -eq 'row' -and $anchors[$i + 1].Level -gt $a.Level) { $deeper = $true }
    if (-not $deeper) { $targets.Add($a.Tool) }
  }
  if ($targets.Count -eq 0) { break }
  if ($round -gt 2 -and $targets.Count -ge $prevTargets) { Write-Host '[crawl] no progress, stopping'; break }
  $prevTargets = $targets.Count
  foreach ($el in $targets) {
    if ($expands -ge $MaxExpands) { break }
    # A node may be re-rendered after a previous invoke in the same pass; stale references are skipped (next round re-reads).
    try { $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); $expands++ } catch {}
    Start-Sleep -Milliseconds 450
  }
  Write-Host ("[crawl] round " + $round + " expanded " + $targets.Count)
  Start-Sleep -Milliseconds 1200
}

$doc = Get-Doc
$anchors = Get-Anchors $doc
$lines = New-Object System.Collections.Generic.List[string]
$lines.Add('url=' + $doc.Current.Name + '  expands=' + $expands)
$moduleX = 0
# depth = rank of the row's indentation among the distinct indentations of its module (robust to DPI / layout)
foreach ($a in $anchors) {
  if ($a.Kind -eq 'module') { $lines.Add('## ' + $a.Label) }
  else {
    $lines.Add(('  ' * ($a.Level - 1)) + '- ' + $a.Label + $(if ($null -ne $a.Tool) { '  [+]' } else { '' }))
  }
}
if ($Out -ne '') {
  $dir = Split-Path -Parent $Out
  if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  [System.IO.File]::WriteAllText($Out, ($lines -join "`r`n"), (New-Object System.Text.UTF8Encoding($false)))
}
Write-Host ("[crawl] expands=" + $expands + " rows=" + $anchors.Count + " -> " + $Out)

if ($Shot -ne '') {
  $hwnd = $proc.MainWindowHandle
  $wasMin = [UiaWin2]::IsIconic($hwnd)
  if ($wasMin) { [void][UiaWin2]::ShowWindow($hwnd, 4); Start-Sleep -Milliseconds 1500 }
  try {
    $r = New-Object UiaWin2+RECT
    [void][UiaWin2]::GetWindowRect($hwnd, [ref]$r)
    $bmp = New-Object System.Drawing.Bitmap ($r.Right - $r.Left), ($r.Bottom - $r.Top)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $hdc = $g.GetHdc()
    [void][UiaWin2]::PrintWindow($hwnd, $hdc, 2)
    $g.ReleaseHdc($hdc); $g.Dispose()
    $bmp.Save($Shot, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
  } finally {
    if ($wasMin) { [void][UiaWin2]::ShowWindow($hwnd, 7) }
  }
}
