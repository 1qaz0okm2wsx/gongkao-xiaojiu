# tools/uia-dump.ps1 - Read-only dump of the accessibility tree of the USER'S already-open Edge window.
# NEVER closes / restarts Edge. NEVER moves the mouse. NEVER sends keystrokes.
# Usage: powershell -ExecutionPolicy Bypass -File tools\uia-dump.ps1 [-Out <file>] [-MaxNodes 3000] [-Pattern <text>]
param(
  [string]$Out = '',
  [int]$MaxNodes = 4000,
  [string]$Pattern = ''
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$procs = Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -notmatch '--type=' -and $_.CommandLine -notmatch 'remote-debugging-port' }
$pids = @($procs | ForEach-Object { $_.ProcessId })
$wins = @(Get-Process msedge -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and ($pids -contains $_.Id) })
if ($wins.Count -eq 0) { throw 'no user Edge window found' }

$lines = New-Object System.Collections.Generic.List[string]
$invokable = New-Object System.Collections.Generic.List[object]
$root = [System.Windows.Automation.AutomationElement]::RootElement
foreach ($w in $wins) {
  $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, $w.Id)
  $tops = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)
  foreach ($top in $tops) {
    $lines.Add(("WINDOW pid=" + $w.Id + " name=" + $top.Current.Name))
    $docs = $top.FindAll([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Document)))
    foreach ($d in $docs) {
      $lines.Add("  DOCUMENT name=" + $d.Current.Name)
      $all = $d.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
      $n = 0
      foreach ($e in $all) {
        if ($n -ge $MaxNodes) { $lines.Add("  ... truncated at $MaxNodes nodes"); break }
        $n++
        $c = $e.Current
        $name = $c.Name
        if ($name.Length -gt 90) { $name = $name.Substring(0, 90) + '...' }
        $r = $c.BoundingRectangle
        $flags = ''
        $canInvoke = $false
        $pat = $null
        if ($e.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pat)) { $flags += 'I'; $canInvoke = $true }
        if ($e.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pat)) { $flags += 'V' }
        if ($e.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pat)) { $flags += 'E' }
        if ($e.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pat)) { $flags += 'S' }
        if ($e.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$pat)) { $flags += 'T' }
        if ($e.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$pat)) { $flags += 'L' }
        $line = "    [" + $n + "] " + $c.ControlType.ProgrammaticName.Replace('ControlType.', '') + " '" + $name + "' cls=" + $c.ClassName + " rect=" + [int]$r.X + "," + [int]$r.Y + "," + [int]$r.Width + "," + [int]$r.Height + " off=" + $c.IsOffscreen + " pat=" + $flags
        $lines.Add($line)
        if ($canInvoke) { $invokable.Add([pscustomobject]@{ Index = $n; Type = $c.ControlType.ProgrammaticName.Replace('ControlType.', ''); Name = $name; X = [int]($r.X + $r.Width / 2); Y = [int]($r.Y + $r.Height / 2); W = [int]$r.Width; H = [int]$r.Height }) }
      }
    }
  }
}
$lines.Add('')
$lines.Add('=== INVOKABLE SUMMARY ===')
$k = 0
foreach ($i in $invokable) { $k++; if ($Pattern -eq '' -or $i.Name -like "*$Pattern*") { $lines.Add(("  {0}. {1} '{2}' at {3},{4} size {5}x{6}" -f $k, $i.Type, $i.Name, $i.X, $i.Y, $i.W, $i.H)) } }

$text = $lines -join "`r`n"
if ($Out -ne '') {
  $dir = Split-Path -Parent $Out
  if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  [System.IO.File]::WriteAllText($Out, $text, (New-Object System.Text.UTF8Encoding($false)))
  Write-Host ("[uia] wrote " + $lines.Count + " lines to " + $Out)
} else {
  Write-Output $text
}
