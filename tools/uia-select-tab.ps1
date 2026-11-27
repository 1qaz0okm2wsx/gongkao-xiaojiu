# tools/uia-select-tab.ps1 — Activate (select) an existing Edge tab whose title matches a pattern.
# Pure UIA SelectionItemPattern: no mouse, no keyboard, no new windows, nothing closed.
param(
  [string]$Match = '粉笔',
  [int]$WaitMs = 2500
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$A = [System.Windows.Automation.AutomationElement]
$TS = [System.Windows.Automation.TreeScope]
$CT = [System.Windows.Automation.ControlType]

$procs = Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -notmatch '--type=' -and $_.CommandLine -notmatch 'remote-debugging-port' }
$pids = @($procs | ForEach-Object { $_.ProcessId })
$wins = @(Get-Process msedge -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and ($pids -contains $_.Id) })
if ($wins.Count -eq 0) { throw 'no user Edge window found' }
$root = [System.Windows.Automation.AutomationElement]::RootElement

# Scan EVERY Edge top-level window: the tab may live in a non-first window.
$found = $false
foreach ($win in $wins) {
  $tops = $root.FindAll($TS::Children, (New-Object System.Windows.Automation.PropertyCondition($A::ProcessIdProperty, $win.Id)))
  foreach ($top in $tops) {
    $tabs = $top.FindAll($TS::Descendants, (New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, $CT::TabItem)))
    foreach ($t in $tabs) {
      if ($t.Current.Name -like ('*' + $Match + '*')) {
        $sip = $t.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
        $sip.Select()
        Write-Output ('[uia] selected tab: ' + $t.Current.Name)
        $found = $true
        break
      }
    }
    if ($found) { break }
  }
  if ($found) { break }
}
if (-not $found) { Write-Output ('[uia] NO TAB matching ' + $Match); exit 2 }
Start-Sleep -Milliseconds $WaitMs
