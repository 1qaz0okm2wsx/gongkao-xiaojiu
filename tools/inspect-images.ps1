Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$A=[System.Windows.Automation.AutomationElement]
$CT=[System.Windows.Automation.ControlType]
$tops=$A::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children,[System.Windows.Automation.Condition]::TrueCondition)
$top=$null
foreach($t in $tops){ if($t.Current.ClassName -eq 'Chrome_WidgetWin_1' -and $t.Current.Name -match '2026'){ $top=$t } }
if($null -eq $top){ throw 'no report window' }
$imgs=$top.FindAll([System.Windows.Automation.TreeScope]::Descendants,(New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty,$CT::Image)))
$n=0
foreach($img in $imgs){
  $c=$img.Current
  if($c.BoundingRectangle.Width -lt 100 -or $c.BoundingRectangle.Height -lt 80){ continue }
  $n++; if($n -gt 40){break}
  $legacy=''
  try { $p=$img.GetCurrentPattern([System.Windows.Automation.LegacyIAccessiblePattern]::Pattern); $legacy=$p.Current.Value } catch {}
  $val=''
  try { $p=$img.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern); $val=$p.Current.Value } catch {}
  "["+$n+"] name=["+$c.Name+"] cls=["+$c.ClassName+"] aid=["+$c.AutomationId+"] rect="+$c.BoundingRectangle+" legacy=["+$legacy+"] val=["+$val+"]"
}
