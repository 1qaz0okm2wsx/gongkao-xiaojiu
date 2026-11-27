Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$A=[System.Windows.Automation.AutomationElement]
$CT=[System.Windows.Automation.ControlType]
$tops=$A::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children,[System.Windows.Automation.Condition]::TrueCondition)
$top=$null
foreach($t in $tops){ if($t.Current.ClassName -eq 'Chrome_WidgetWin_1' -and $t.Current.Name -match '2026'){ $top=$t } }
if($null -eq $top){ throw 'no report window' }
$edits=$top.FindAll([System.Windows.Automation.TreeScope]::Descendants,(New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty,$CT::Edit)))
foreach($e in $edits){ $c=$e.Current; if($c.Name -match '地址|搜索'){ "EDIT name=["+$c.Name+"] aid="+$c.AutomationId; try{$p=$e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern); "VALUE="+$p.Current.Value}catch{} } }
$btns=$top.FindAll([System.Windows.Automation.TreeScope]::Descendants,(New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty,$CT::Button)))
foreach($b in $btns){ $c=$b.Current; if($c.BoundingRectangle.Top -lt 180){ "BTN name=["+$c.Name+"] aid="+$c.AutomationId+" cls="+$c.ClassName+" rect="+$c.BoundingRectangle } }
