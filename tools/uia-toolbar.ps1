# tools/uia-toolbar.ps1 - list visible Edge toolbar buttons (read-only) to find the Back button name.
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$A = [System.Windows.Automation.AutomationElement]
$procs = Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -notmatch '--type=' -and $_.CommandLine -notmatch 'remote-debugging-port' }
$pids = @($procs | ForEach-Object { $_.ProcessId })
$wins = @(Get-Process msedge -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and ($pids -contains $_.Id) })
if ($wins.Count -eq 0) { throw 'no user Edge window' }
$tops = [System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, (New-Object System.Windows.Automation.PropertyCondition($A::ProcessIdProperty, $wins[0].Id)))
foreach ($t in $tops) {
  $btns = $t.FindAll([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)))
  foreach ($b in $btns) {
    $c = $b.Current
    if ($c.IsOffscreen -eq $false -and $c.BoundingRectangle.Top -lt 160) {
      Write-Output ("BTN '" + $c.Name + "' cls=" + $c.ClassName + " aid=" + $c.AutomationId)
    }
  }
}
