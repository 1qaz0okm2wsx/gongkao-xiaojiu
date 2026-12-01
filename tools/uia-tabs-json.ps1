# tools/uia-tabs-json.ps1 - Read-only JSON snapshot of the USER'S open Edge windows/tabs.
# Never closes/restarts Edge, never selects a tab.
param([string]$Out = '')
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$A = [System.Windows.Automation.AutomationElement]
$TS = [System.Windows.Automation.TreeScope]
$CT = [System.Windows.Automation.ControlType]

$procs = Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object {
  $_.CommandLine -notmatch '--type=' -and $_.CommandLine -notmatch 'remote-debugging-port'
}
$pids = @($procs | ForEach-Object { $_.ProcessId })
$root = [System.Windows.Automation.AutomationElement]::RootElement
$tops = @($root.FindAll($TS::Children, [System.Windows.Automation.Condition]::TrueCondition) |
  Where-Object { $pids -contains $_.Current.ProcessId -and $_.Current.ClassName -eq 'Chrome_WidgetWin_1' })

$windows = @()
foreach ($top in $tops) {
  $tabs = @()
  $items = $top.FindAll($TS::Descendants, (New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, $CT::TabItem)))
  foreach ($t in $items) {
    $selected = $false
    try { $selected = $t.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Current.IsSelected } catch {}
    $tabs += @{ name = [string]$t.Current.Name; selected = $selected }
  }
  $windows += @{ name = [string]$top.Current.Name; tabs = $tabs }
}
$result = @{ ok = $true; edgeRunning = ($pids.Count -gt 0); windows = $windows }
$json = $result | ConvertTo-Json -Depth 6 -Compress
if ($Out -ne '') { [System.IO.File]::WriteAllText($Out, $json, (New-Object System.Text.UTF8Encoding($false))) }
Write-Output $json
