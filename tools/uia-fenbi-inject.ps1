# tools/uia-fenbi-inject.ps1 - Reuse the USER'S already-open Edge window to run the Fenbi crawler.
# HARD RULES: never starts/closes/restarts Edge, never closes tabs, never copies the profile.
# It selects an existing Fenbi tab (or an existing blank tab and navigates it), then types a
# javascript: bookmarklet into that window's omnibox. Output is one JSON object for the updater.
#
# Exit codes: 0 injected, 2 no reusable tab, 3 navigation failed, 4 injection failed.
param(
  [int]$Port = 8788,
  [string]$FenbiUrl = 'https://www.fenbi.com/spa/tiku/guide/catalog',
  [int]$WaitMs = 2500,
  [string]$Out = ''
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class FenbiUiaWin {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
}
'@

$A = [System.Windows.Automation.AutomationElement]
$TS = [System.Windows.Automation.TreeScope]
$CT = [System.Windows.Automation.ControlType]

function Write-Result($obj, [int]$code) {
  $json = $obj | ConvertTo-Json -Compress -Depth 5
  if ($Out -ne '') { [System.IO.File]::WriteAllText($Out, $json, (New-Object System.Text.UTF8Encoding($false))) }
  Write-Output $json
  exit $code
}

function Get-Omnibox($top) {
  $edits = $top.FindAll($TS::Descendants, (New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, $CT::Edit)))
  foreach ($e in $edits) {
    if ($e.Current.ClassName -eq 'OmniboxViewViews') { return $e }
  }
  return $null
}

function Commit-Omnibox($top, $text) {
  $edit = Get-Omnibox $top
  if ($null -eq $edit) { return $false }
  $vp = $edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
  [void][FenbiUiaWin]::SetForegroundWindow([IntPtr]$top.Current.NativeWindowHandle)
  for ($attempt = 1; $attempt -le 4; $attempt++) {
    $edit.SetFocus()
    Start-Sleep -Milliseconds 200
    $vp.SetValue($text)
    Start-Sleep -Milliseconds 300
    [System.Windows.Forms.SendKeys]::SendWait('{ESC}')
    Start-Sleep -Milliseconds 150
    $edit.SetFocus()
    Start-Sleep -Milliseconds 150
    $current = ''
    try { $current = $vp.Current.Value } catch {}
    if ($current -eq $text) {
      $focused = [System.Windows.Automation.AutomationElement]::FocusedElement
      $ok = ($null -ne $focused) -and ($focused.Current.ControlType -eq $CT::Edit) -and ($focused.Current.ClassName -eq 'OmniboxViewViews')
      if ($ok) {
        [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
        return $true
      }
    }
    Start-Sleep -Milliseconds 150
  }
  return $false
}

$procs = Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object {
  $_.CommandLine -notmatch '--type=' -and $_.CommandLine -notmatch 'remote-debugging-port'
}
$pids = @($procs | ForEach-Object { $_.ProcessId })
if ($pids.Count -eq 0) {
  Write-Result @{ ok = $false; error = 'EDGE_NOT_RUNNING'; message = 'no user Edge process' } 2
}

$root = [System.Windows.Automation.AutomationElement]::RootElement
$tops = @($root.FindAll($TS::Children, [System.Windows.Automation.Condition]::TrueCondition) |
  Where-Object { $pids -contains $_.Current.ProcessId -and $_.Current.ClassName -eq 'Chrome_WidgetWin_1' })
if ($tops.Count -eq 0) {
  Write-Result @{ ok = $false; error = 'EDGE_WINDOW_NOT_FOUND'; message = 'no user Edge window' } 2
}

$fenbiTab = $null
$fenbiTop = $null
$blankTab = $null
$blankTop = $null
# Build Chinese names from code points so Windows PowerShell 5.1 (UTF-8 without BOM) is safe.
$cnFenbi = [string][char]0x7C89 + [char]0x7B14
$cnBlankNew = [string][char]0x65B0 + [char]0x5EFA + [char]0x6807 + [char]0x7B7E + [char]0x9875
$cnBlank = [string][char]0x65B0 + [char]0x6807 + [char]0x7B7E + [char]0x9875
$fenbiRegex = '(?i)fenbi|FENBI_CRAWL|SHENLUN_CRAWL|XINGCE|' + [regex]::Escape($cnFenbi)
$blankRegex = [regex]::Escape($cnBlankNew) + '|' + [regex]::Escape($cnBlank) + '|New tab'
foreach ($top in $tops) {
  $tabs = $top.FindAll($TS::Descendants, (New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, $CT::TabItem)))
  foreach ($t in $tabs) {
    $name = [string]$t.Current.Name
    if ($null -eq $fenbiTab -and $name -match $fenbiRegex) {
      $fenbiTab = $t; $fenbiTop = $top
    }
    if ($null -eq $blankTab -and $name -match $blankRegex) {
      $blankTab = $t; $blankTop = $top
    }
  }
}

$top = $null
$tab = $null
$isBlank = $false
if ($null -ne $fenbiTab) {
  $top = $fenbiTop; $tab = $fenbiTab
} elseif ($null -ne $blankTab) {
  $top = $blankTop; $tab = $blankTab; $isBlank = $true
} else {
  Write-Result @{
    ok = $false
    error = 'NO_REUSABLE_TAB'
    message = 'No Fenbi tab or blank tab found in the user Edge window. Open https://www.fenbi.com/spa/tiku/guide/catalog in Edge, then rerun.'
  } 2
}

# Select the tab only; never close it.
try {
  $sip = $tab.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
  $sip.Select()
} catch {}
Start-Sleep -Milliseconds 900
[void][FenbiUiaWin]::SetForegroundWindow([IntPtr]$top.Current.NativeWindowHandle)
Start-Sleep -Milliseconds 300

$navigated = $false
if ($isBlank) {
  if (-not (Commit-Omnibox $top $FenbiUrl)) {
    Write-Result @{ ok = $false; error = 'NAVIGATION_COMMIT_FAILED'; tab = [string]$tab.Current.Name } 3
  }
  Start-Sleep -Milliseconds ([Math]::Max(3000, $WaitMs))
  $edit = Get-Omnibox $top
  $url = ''
  try { $url = $edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value } catch {}
  if ($url -notmatch 'fenbi\.com') {
    Write-Result @{ ok = $false; error = 'NAVIGATION_FAILED'; url = $url; tab = [string]$tab.Current.Name } 3
  }
  $navigated = $true
}

$code = "void(fetch('http://127.0.0.1:" + $Port + "/crawler.js').then(r=>r.text()).then(function(s){eval(s)}))"
$js = 'javascript:' + $code
if (-not (Commit-Omnibox $top $js)) {
  Write-Result @{ ok = $false; error = 'INJECT_COMMIT_FAILED'; tab = [string]$tab.Current.Name } 4
}
Start-Sleep -Milliseconds 2500

$title = ''
try { $title = [string]$top.Current.Name } catch {}
$tabName = ''
try { $tabName = [string]$tab.Current.Name } catch {}
$injected = $title -match 'FENBI_CRAWL|SHENLUN_CRAWL|XINGCE_CRAWL|CRAWL_START'
Write-Result @{
  ok = $injected
  committed = $true
  error = $(if ($injected) { $null } else { 'INJECT_NOT_OBSERVED' })
  window = [string]$top.Current.Name
  tab = $tabName
  navigated = $navigated
  title = $title
  port = $Port
  message = $(if ($injected) { 'crawler injected' } else { 'javascript URL committed; updater will verify progress' })
} 0
