Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$A=[System.Windows.Automation.AutomationElement]
$CT=[System.Windows.Automation.ControlType]
$tops=$A::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children,[System.Windows.Automation.Condition]::TrueCondition)
$w=0
foreach($top in $tops){
  if($top.Current.ClassName -ne 'Chrome_WidgetWin_1'){ continue }
  $w++; "WINDOW[$w] name=["+$top.Current.Name+"]"
  $tabs=$top.FindAll([System.Windows.Automation.TreeScope]::Descendants,(New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty,$CT::TabItem)))
  $i=0
  foreach($t in $tabs){ $i++; $sel=''; try{$p=$t.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern);$sel=$p.Current.IsSelected}catch{}; "  TAB[$i] selected="+$sel+" name=["+$t.Current.Name+"]" }
}
