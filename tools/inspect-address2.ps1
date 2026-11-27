Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$A=[System.Windows.Automation.AutomationElement]
$CT=[System.Windows.Automation.ControlType]
$tops=$A::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children,[System.Windows.Automation.Condition]::TrueCondition)
$top=$null
foreach($t in $tops){ if($t.Current.ClassName -eq 'Chrome_WidgetWin_1' -and $t.Current.Name -match '2026'){ $top=$t } }
$edits=$top.FindAll([System.Windows.Automation.TreeScope]::Descendants,(New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty,$CT::Edit)))
$i=0
foreach($e in $edits){ $i++; $c=$e.Current; $vp=''; try{$p=$e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern); $vp=$p.Current.Value}catch{}; "["+$i+"] name=["+$c.Name+"] aid=["+$c.AutomationId+"] cls=["+$c.ClassName+"] rect="+$c.BoundingRectangle+" val=["+$vp+"]" }
