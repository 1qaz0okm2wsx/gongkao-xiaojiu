# tools/uia-act.ps1 - Drive the USER'S already-open Edge window through Windows UI Automation.
# HARD RULES: NEVER closes / restarts Edge, NEVER closes tabs, NEVER moves the mouse, NEVER sends keystrokes.
# Clicks are performed via UIA InvokePattern (accessibility default action); going back uses the toolbar Back button.
# Usage:
#   -Action dump  -Out <tree.txt> [-Arg1 <shot.png>]
#   -Action click -Arg1 "<text>" [-N 1] [-WaitMs 3000] -Out <tree.txt> [-Arg2 <shot.png>]
#   -Action back  [-WaitMs 2500] -Out <tree.txt>
#   -Action shot  -Arg1 <shot.png>
#   -Action tabs  -Out <file.txt>
#   -Action scroll -Arg1 <percent 0-100>
param(
  [string]$Action = 'dump',
  [string]$Arg1 = '',
  [string]$Arg2 = '',
  [string]$Out = '',
  [int]$N = 1,
  [int]$WaitMs = 3000,
  [int]$MaxNodes = 4000,
  [string]$Cls = ''
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Drawing

$sig = @'
using System;
using System.Runtime.InteropServices;
public static class UiaWin {
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int cmd);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
}
'@
Add-Type -TypeDefinition $sig

$A = [System.Windows.Automation.AutomationElement]
$TS = [System.Windows.Automation.TreeScope]
$CT = [System.Windows.Automation.ControlType]

function New-PropCond($prop, $value) { return New-Object System.Windows.Automation.PropertyCondition($prop, $value) }

function Get-UserEdge {
  $procs = Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -notmatch '--type=' -and $_.CommandLine -notmatch 'remote-debugging-port' }
  $pids = @($procs | ForEach-Object { $_.ProcessId })
  $wins = @(Get-Process msedge -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and ($pids -contains $_.Id) })
  if ($wins.Count -eq 0) { throw 'no user Edge window found' }
  return $wins[0]
}

function Get-TopElement($proc) {
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $tops = $root.FindAll($TS::Children, (New-PropCond $A::ProcessIdProperty $proc.Id))
  $best = $null
  foreach ($t in $tops) { if ($t.Current.Name -like '*Edge*') { $best = $t } }
  if ($null -eq $best -and $tops.Count -gt 0) { $best = $tops[0] }
  if ($null -eq $best) { throw 'Edge top-level window element not found' }
  return $best
}

function Get-ActiveDocument($top) {
  $docs = $top.FindAll($TS::Descendants, (New-PropCond $A::ControlTypeProperty $CT::Document))
  # Active tab = the visible document. Hidden (background) tabs are kept offscreen by Edge:
  # pick the document that is NOT offscreen when possible; fall back to first non-zero height.
  foreach ($d in $docs) { if (-not $d.Current.IsOffscreen -and $d.Current.BoundingRectangle.Height -gt 0) { return $d } }
  foreach ($d in $docs) { if ($d.Current.BoundingRectangle.Height -gt 0) { return $d } }
  if ($docs.Count -gt 0) { return $docs[0] }
  return $null
}

function Get-Url($top) {
  try {
    $edits = $top.FindAll($TS::Descendants, (New-PropCond $A::ControlTypeProperty $CT::Edit))
    foreach ($ed in $edits) { if ($ed.Current.Name -match 'address|search|\u5730\u5740') { return $ed.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value } }
    return ''
  } catch { return '' }
}

function Save-Shot($proc, $path) {
  $hwnd = $proc.MainWindowHandle
  # If Edge is minimized: restore WITHOUT activation just for the capture, then put it back as the user left it.
  $wasMin = [UiaWin]::IsIconic($hwnd)
  if ($wasMin) { [void][UiaWin]::ShowWindow($hwnd, 4); Start-Sleep -Milliseconds 1500 }
  try {
    $r = New-Object UiaWin+RECT
    [void][UiaWin]::GetWindowRect($hwnd, [ref]$r)
    $w = $r.Right - $r.Left; $h = $r.Bottom - $r.Top
    if ($w -le 0 -or $h -le 0) { throw 'bad window rect' }
    $bmp = New-Object System.Drawing.Bitmap $w, $h
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $hdc = $g.GetHdc()
    [void][UiaWin]::PrintWindow($hwnd, $hdc, 2)
    $g.ReleaseHdc($hdc); $g.Dispose()
    $dir = Split-Path -Parent $path
    if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
  } finally {
    if ($wasMin) { [void][UiaWin]::ShowWindow($hwnd, 7) }
  }
}

function Write-Tree($doc, $out, $maxNodes, $top) {
  $lines = New-Object System.Collections.Generic.List[string]
  $url = Get-Url $top
  $lines.Add('URL=' + $url)
  if ($null -eq $doc) { $lines.Add('NO DOCUMENT') }
  else {
    $lines.Add('DOCUMENT name=' + $doc.Current.Name)
    $all = $doc.FindAll($TS::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    $n = 0
    foreach ($e in $all) {
      $c = $e.Current
      $type = $c.ControlType.ProgrammaticName.Replace('ControlType.', '')
      $name = $c.Name
      if ($type -eq 'Text' -and $name -eq '') { continue }
      if ($n -ge $maxNodes) { $lines.Add("... truncated at $maxNodes nodes"); break }
      $n++
      if ($name.Length -gt 110) { $name = $name.Substring(0, 110) + '...' }
      $flags = ''; $pat = $null
      if ($e.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pat)) { $flags += 'I' }
      if ($e.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pat)) { $flags += 'V' }
      if ($e.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pat)) { $flags += 'E' }
      if ($e.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pat)) { $flags += 'S' }
      if ($e.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$pat)) { $flags += 'T' }
      $lines.Add(("[" + $n + "] " + $type + " '" + $name + "' cls=" + $c.ClassName + " off=" + $c.IsOffscreen + " pat=" + $flags))
    }
  }
  if ($out -ne '') {
    $dir = Split-Path -Parent $out
    if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    [System.IO.File]::WriteAllText($out, ($lines -join "`r`n"), (New-Object System.Text.UTF8Encoding($false)))
  }
  return $lines
}

$proc = Get-UserEdge
$top = Get-TopElement $proc

switch ($Action) {
  'dump' {
    $doc = Get-ActiveDocument $top
    $lines = Write-Tree $doc $Out $MaxNodes $top
    if ($Arg1 -ne '') { Save-Shot $proc $Arg1 }
    Write-Host ("[uia] dump ok url=" + (Get-Url $top))
  }
  'shot' {
    Save-Shot $proc $Arg1
    Write-Host ("[uia] shot " + $Arg1)
  }
  'click' {
    $doc = Get-ActiveDocument $top
    if ($null -eq $doc) { throw 'no document' }
    $all = $doc.FindAll($TS::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    $matches = New-Object System.Collections.Generic.List[object]
    $i = 0
    $textCond = New-PropCond $A::ControlTypeProperty $CT::Text
    foreach ($e in $all) {
      $i++
      $pat = $null
      if (-not $e.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pat)) { continue }
      $c = $e.Current
      # label = own name + direct child text (cards / tree rows often expose an empty own name)
      $label = $c.Name
      if ($label -eq '' -or $label.Length -lt 40) {
        $parts = @()
        $kids = $e.FindAll($TS::Children, $textCond)
        foreach ($k in $kids) { if ($k.Current.Name -ne '') { $parts += $k.Current.Name } }
        if ($parts.Count -gt 0) { $label = ($label + ' ' + ($parts -join ' ')).Trim() }
      }
      $okName = ($Arg1 -eq '' -or $Arg1 -eq ' ') -or ($label -like ('*' + $Arg1 + '*'))
      $okCls = ($Cls -eq '') -or ($c.ClassName -like ('*' + $Cls + '*'))
      if ($okName -and $okCls) { $matches.Add([pscustomobject]@{ Index = $i; El = $e; Type = $c.ControlType.ProgrammaticName.Replace('ControlType.', ''); Name = $label }) }
    }
    if ($matches.Count -eq 0) { Write-Host ("[uia] NO MATCH for '" + $Arg1 + "' cls='" + $Cls + "'"); exit 2 }
    if ($N -gt $matches.Count) { Write-Host ("[uia] only " + $matches.Count + " matches for '" + $Arg1 + "'"); exit 2 }
    $target = $matches[$N - 1]
    $sip = $null
    if ($target.El.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$sip)) { try { $sip.ScrollIntoView() } catch {} }
    $ip = $target.El.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    $ip.Invoke()
    Write-Host ("[uia] clicked #" + $target.Index + " " + $target.Type + " '" + $target.Name + "' (matches=" + $matches.Count + ")")
    Start-Sleep -Milliseconds $WaitMs
    $doc2 = Get-ActiveDocument $top
    $lines = Write-Tree $doc2 $Out $MaxNodes $top
    if ($Arg2 -ne '') { Save-Shot $proc $Arg2 }
    Write-Host ("[uia] now url=" + (Get-Url $top))
  }
  'list' {
    $doc = Get-ActiveDocument $top
    if ($null -eq $doc) { throw 'no document' }
    $all = $doc.FindAll($TS::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    $lines = @()
    $lines += 'URL=' + (Get-Url $top)
    $i = 0
    $textCond = New-PropCond $A::ControlTypeProperty $CT::Text
    foreach ($e in $all) {
      $i++
      $pat = $null
      if (-not $e.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pat)) { continue }
      $c = $e.Current
      $label = $c.Name
      $parts = @()
      $kids = $e.FindAll($TS::Children, $textCond)
      foreach ($k in $kids) { if ($k.Current.Name -ne '') { $parts += $k.Current.Name } }
      if ($parts.Count -gt 0) { $label = ($label + ' | ' + ($parts -join ' | ')).Trim() }
      if ($label.Length -gt 140) { $label = $label.Substring(0, 140) + '...' }
      $lines += ("[" + $i + "] " + $c.ControlType.ProgrammaticName.Replace('ControlType.', '') + " cls=" + $c.ClassName + " '" + $label + "'")
    }
    if ($Out -ne '') { [System.IO.File]::WriteAllText($Out, ($lines -join "`r`n"), (New-Object System.Text.UTF8Encoding($false))) }
    Write-Host ("[uia] list ok count=" + $lines.Count)
  }
  'reload' {
    # Restore the page to its default state (e.g. collapse a tree that was expanded during exploration).
    $btns = $top.FindAll($TS::Descendants, (New-PropCond $A::ControlTypeProperty $CT::Button))
    $btn = $null
    foreach ($b in $btns) { if ($b.Current.ClassName -eq 'ReloadButton' -or $b.Current.Name -match '^(\u5237\u65b0|Reload)') { $btn = $b } }
    if ($null -eq $btn) { throw 'Reload button not found' }
    $btn.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
    Write-Host '[uia] reload'
    Start-Sleep -Milliseconds $WaitMs
    Write-Host ("[uia] now url=" + (Get-Url $top))
  }
  'back' {
    $btns = $top.FindAll($TS::Descendants, (New-PropCond $A::ControlTypeProperty $CT::Button))
    $btn = $null
    foreach ($b in $btns) { if ($b.Current.ClassName -eq 'BackForwardButton' -and $b.Current.Name -match '^(\u8fd4\u56de|\u540e\u9000|Back)') { $btn = $b } }
    if ($null -eq $btn) { throw 'Back button not found' }
    $btn.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
    Write-Host '[uia] back'
    Start-Sleep -Milliseconds $WaitMs
    $doc = Get-ActiveDocument $top
    $lines = Write-Tree $doc $Out $MaxNodes $top
    Write-Host ("[uia] now url=" + (Get-Url $top))
  }
  'tabs' {
    $tabs = $top.FindAll($TS::Descendants, (New-PropCond $A::ControlTypeProperty $CT::TabItem))
    $lines = @()
    $k = 0
    foreach ($t in $tabs) { $k++; $sel = $t.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Current.IsSelected; $lines += ("[" + $k + "] selected=" + $sel + " " + $t.Current.Name) }
    if ($Out -ne '') { [System.IO.File]::WriteAllText($Out, ($lines -join "`r`n"), (New-Object System.Text.UTF8Encoding($false))) }
    $lines | ForEach-Object { Write-Host $_ }
  }
  'scroll' {
    $doc = Get-ActiveDocument $top
    $sp = $doc.GetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern)
    $sp.SetScrollPercent([System.Windows.Automation.ScrollPattern]::NoScroll, [double]$Arg1)
    Start-Sleep -Milliseconds 700
    Write-Host ("[uia] scrolled to " + $Arg1 + "%")
  }
  default { throw ('unknown action ' + $Action) }
}
