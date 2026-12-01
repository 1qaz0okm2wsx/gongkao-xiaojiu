# tools/uia-eval.ps1 — Inject a javascript: URL into the USER'S already-open Edge omnibox.
# Same rules as uia-goto.ps1: no new browser, no new window, no tab close; only the active tab's address bar.
# Edge inline autocomplete appends stray characters after SetValue; this script dismisses it with ESC,
# re-checks the exact value, and only then sends Enter while the omnibox is focused.
param(
  [string]$Match = 'Microsoft',
  [Parameter(Mandatory = $true)][string]$Code,
  [int]$WaitMs = 3000
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class UiaEvalWin {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
}
'@
$A = [System.Windows.Automation.AutomationElement]
$CT = [System.Windows.Automation.ControlType]
$tops = $A::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
$top = $null
foreach ($t in $tops) {
  if ($t.Current.ClassName -eq 'Chrome_WidgetWin_1' -and $t.Current.Name -like ('*' + $Match + '*')) { $top = $t; break }
}
if ($null -eq $top) { throw "no Edge window matching '$Match'" }
$edit = $null
$edits = $top.FindAll([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, $CT::Edit)))
foreach ($e in $edits) { if ($e.Current.ClassName -eq 'OmniboxViewViews') { $edit = $e; break } }
if ($null -eq $edit) { throw 'omnibox not found' }
$vp = $edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
$url = 'javascript:' + $Code
[void][UiaEvalWin]::SetForegroundWindow([IntPtr]$top.Current.NativeWindowHandle)
$entered = $false
for ($attempt = 1; $attempt -le 4; $attempt++) {
  $edit.SetFocus()
  Start-Sleep -Milliseconds 200
  $vp.SetValue($url)
  Start-Sleep -Milliseconds 300
  [System.Windows.Forms.SendKeys]::SendWait('{ESC}')
  Start-Sleep -Milliseconds 150
  $edit.SetFocus()
  Start-Sleep -Milliseconds 150
  $current = ''
  try { $current = $vp.Current.Value } catch {}
  if ($current -eq $url) {
    $focused = [System.Windows.Automation.AutomationElement]::FocusedElement
    $ok = ($null -ne $focused) -and ($focused.Current.ControlType -eq $CT::Edit) -and ($focused.Current.ClassName -eq 'OmniboxViewViews')
    if ($ok) {
      [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
      $entered = $true
      break
    }
  }
  Start-Sleep -Milliseconds 200
}
if (-not $entered) { throw 'could not commit javascript: URL (autocomplete mismatch)' }
Start-Sleep -Milliseconds $WaitMs
$after = ''
try { $after = $vp.Current.Value } catch {}
Write-Host ("[uia-eval] title=" + $top.Current.Name)
Write-Host ("[uia-eval] omnibox=" + $after)
