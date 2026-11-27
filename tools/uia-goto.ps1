param(
  [string]$Match = '2026',
  [string]$Url = '',
  [int]$WaitMs = 5000
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
$sig = @'
using System;
using System.Runtime.InteropServices;
public static class UiaNavWin {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
}
'@
Add-Type -TypeDefinition $sig
$A=[System.Windows.Automation.AutomationElement]
$CT=[System.Windows.Automation.ControlType]
$tops=$A::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children,[System.Windows.Automation.Condition]::TrueCondition)
$top=$null
foreach($t in $tops){ if($t.Current.ClassName -eq 'Chrome_WidgetWin_1' -and $t.Current.Name -like ('*' + $Match + '*')){ $top=$t; break } }
if($null -eq $top){ throw "no Edge window matching '$Match'" }
$edit=$null
$edits=$top.FindAll([System.Windows.Automation.TreeScope]::Descendants,(New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty,$CT::Edit)))
foreach($e in $edits){ if($e.Current.ClassName -eq 'OmniboxViewViews'){ $edit=$e; break } }
if($null -eq $edit){ throw 'omnibox not found' }
$vp=$edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
$before=$vp.Current.Value
[void][UiaNavWin]::SetForegroundWindow([IntPtr]$top.Current.NativeWindowHandle)
$edit.SetFocus()
Start-Sleep -Milliseconds 250
$vp.SetValue($Url)
Start-Sleep -Milliseconds 250
# Try committing via accessibility default action first; if the URL doesn't change, use Enter
# only after verifying UIA still reports the omnibox as the focused element.
try { $legacy=$edit.GetCurrentPattern([System.Windows.Automation.LegacyIAccessiblePattern]::Pattern); $legacy.DoDefaultAction() } catch {}
Start-Sleep -Milliseconds 600
$current=''
try { $current=$vp.Current.Value } catch {}
if($current -eq $Url){
  $focused=[System.Windows.Automation.AutomationElement]::FocusedElement
  $focusedOk = ($null -ne $focused) -and ($focused.Current.ControlType -eq $CT::Edit) -and ($focused.Current.ClassName -eq 'OmniboxViewViews')
  if($focusedOk){ [System.Windows.Forms.SendKeys]::SendWait('{ENTER}') } else { throw 'omnibox not focused; refusing to send Enter' }
}
Start-Sleep -Milliseconds $WaitMs
$after=''
try { $after=$vp.Current.Value } catch {}
Write-Host ("[uia-goto] before=" + $before)
Write-Host ("[uia-goto] after=" + $after)
Write-Host ("[uia-goto] title=" + $top.Current.Name)
