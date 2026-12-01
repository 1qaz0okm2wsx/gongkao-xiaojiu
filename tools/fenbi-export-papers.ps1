# tools/fenbi-export-papers.ps1 — 用用户已经打开的 Edge 逐套导出粉笔历年试卷。
#
# 不新开浏览器、不复制 Edge 配置/Cookie；只操作当前 Edge 标签页的地址栏与页面文本。
# 每套试卷：
#   1) /api/xingce/papers/{id}                     -> 取得 checkId
#   2) /api/xingce/universal/auth/solutions?...    -> 整套题干/选项/答案/解析
#   3) /api/xingce/solution/keypoints?ids=...      -> 每题考点
#   4) /api/pdf/tiku/xingce/paper/{id}             -> 原卷 PDF（浏览器下载）
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools/fenbi-export-papers.ps1 -Limit 3
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools/fenbi-export-papers.ps1
param(
  [int]$Limit = 0,
  [switch]$SkipPdf,
  [switch]$Force,
  [string]$Downloads = 'D:\Downloads'
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class FenbiWin {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
}
'@

$A = [System.Windows.Automation.AutomationElement]
$TS = [System.Windows.Automation.TreeScope]
$CT = [System.Windows.Automation.ControlType]

$repo = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
# 题库是唯一数据源：导出过程文件放 历年试卷/题库/.build/export，目录快照读 历年试卷/题库/.build/national-catalog.json。
$paperDir = Join-Path $repo 'gongkao-app\历年试卷\题库\.build\export'
$rawDir = Join-Path $paperDir 'raw'
$pdfDir = Join-Path $paperDir 'pdf'
New-Item -ItemType Directory -Force -Path $rawDir, $pdfDir | Out-Null
$catalogPath = Join-Path $repo 'gongkao-app\历年试卷\题库\.build\national-catalog.json'
if (-not (Test-Path $catalogPath)) { throw "catalog.json 不存在：$catalogPath" }
$catalog = Get-Content -Raw -Encoding UTF8 $catalogPath | ConvertFrom-Json
$papers = @($catalog.papers)
if ($Limit -gt 0) { $papers = @($papers | Select-Object -First $Limit) }

function Write-Utf8([string]$path, [string]$text) {
  [System.IO.File]::WriteAllText($path, $text, (New-Object System.Text.UTF8Encoding($false)))
}

function Find-EdgeTop {
  $tops = $A::RootElement.FindAll($TS::Children, [System.Windows.Automation.Condition]::TrueCondition)
  $candidates = @()
  foreach ($t in $tops) {
    if ($t.Current.ClassName -ne 'Chrome_WidgetWin_1') { continue }
    $name = $t.Current.Name
    if ($name -like '*tiku.fenbi.com*' -or $name -like '*粉笔*' -or $name -like '*universal/auth*' -or $name -like '*urlimg.fenbi.com*') {
      $candidates += $t
    }
  }
  if ($candidates.Count -eq 0) { throw '找不到已打开的粉笔 Edge 窗口（请保留一个粉笔标签页）' }
  return $candidates[0]
}

$script:top = Find-EdgeTop
[void][FenbiWin]::SetForegroundWindow([IntPtr]$script:top.Current.NativeWindowHandle)

function Get-Omnibox {
  $edits = $script:top.FindAll($TS::Descendants, (New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, $CT::Edit)))
  foreach ($e in $edits) {
    if ($e.Current.ClassName -eq 'OmniboxViewViews') { return $e }
  }
  throw 'omnibox not found'
}

function Get-DocumentText {
  try {
    $docs = $script:top.FindAll($TS::Descendants, (New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, $CT::Document)))
    $doc = $null
    foreach ($d in $docs) {
      if (-not $d.Current.IsOffscreen -and $d.Current.BoundingRectangle.Height -gt 0) { $doc = $d; break }
    }
    if ($null -eq $doc -and $docs.Count -gt 0) { $doc = $docs[0] }
    if ($null -eq $doc) { return '' }
    $tp = $null
    if ($doc.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$tp)) {
      return $tp.DocumentRange.GetText(-1)
    }
  } catch {
    # 页面正在导航时 UIA 元素会暂时失效（ElementNotAvailable），下一次轮询即可。
    return ''
  }
  return ''
}

function Navigate-To([string]$url, [string]$marker, [int]$timeoutMs = 15000) {
  $deadline = (Get-Date).AddMilliseconds($timeoutMs)
  $attempt = 0
  while ($attempt -lt 2) {
    $attempt += 1
    $edit = Get-Omnibox
    $vp = $edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
    [void][FenbiWin]::SetForegroundWindow([IntPtr]$script:top.Current.NativeWindowHandle)
    $edit.SetFocus()
    Start-Sleep -Milliseconds 180
    $vp.SetValue($url)
    Start-Sleep -Milliseconds 260
    # Edge 地址栏自动补全可能在内联建议后追加字符；先 Esc 关闭建议，再精确回车。
    [System.Windows.Forms.SendKeys]::SendWait('{ESC}')
    Start-Sleep -Milliseconds 120
    $edit.SetFocus()
    Start-Sleep -Milliseconds 180
    [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
    $probeDeadline = [Math]::Min($deadline.Ticks, (Get-Date).AddSeconds(8).Ticks)
    while ((Get-Date).Ticks -lt $probeDeadline) {
      Start-Sleep -Milliseconds 350
      $text = Get-DocumentText
      if ($text.Contains($marker)) { return $text }
    }
    if ((Get-Date) -ge $deadline) { break }
  }
  $last = Get-DocumentText
  throw "等待页面超时：$url（最后文本前 120 字：$($last.Substring(0, [Math]::Min(120, $last.Length)))）"
}

function Clean-JsonText([string]$text) {
  # Edge 的中文打印扩展会在 JSON 末尾附加「优质打印」等文字；按首个 JSON 值的类型截取。
  $firstObj = $text.IndexOf('{')
  $firstArr = $text.IndexOf('[')
  if ($firstArr -ge 0 -and ($firstObj -lt 0 -or $firstArr -lt $firstObj)) {
    $start = $firstArr
    $last = $text.LastIndexOf(']')
  } else {
    $start = $firstObj
    $last = $text.LastIndexOf('}')
  }
  if ($start -lt 0) { return $text.Trim() }
  if ($last -lt $start) { return $text.Substring($start).Trim() }
  return $text.Substring($start, $last - $start + 1)
}

function Save-PaperJson([object]$paper, [string]$kind, [string]$url, [string]$marker, [int]$timeoutMs = 15000) {
  $path = Join-Path $rawDir ("{0}.{1}.json" -f $paper.paperId, $kind)
  if (-not $Force -and (Test-Path $path)) {
    $existing = Get-Content -Raw -Encoding UTF8 $path
    if ($existing.Length -gt 10) {
      Write-Host ("  [skip] {0} 已存在 ({1} chars)" -f $kind, $existing.Length)
      return $existing
    }
  }
  $text = Navigate-To $url $marker $timeoutMs
  $json = Clean-JsonText $text
  $valid = switch ($kind) {
    'info' { $json -match '"encodeCheckInfo"' }
    'solutions' { $json -match '"solutions"\s*:' }
    'keypoints' { $json.StartsWith('[') }
    default { $true }
  }
  if (-not $valid) {
    throw "接口返回异常：$url -> $($json.Substring(0, [Math]::Min(300, $json.Length)))"
  }
  if ($json.Length -lt 1500 -and $json -match '"msg"\s*:') {
    throw "接口拒绝访问：$url -> $($json.Substring(0, [Math]::Min(200, $json.Length)))"
  }
  Write-Utf8 $path $json
  Write-Host ("  [ok] {0} -> {1} ({2} chars)" -f $kind, $path, $json.Length)
  return $json
}

function Trigger-PdfDownload([object]$paper) {
  $target = Join-Path $pdfDir $paper.pdfFile
  if (-not $Force -and (Test-Path $target)) {
    $size = (Get-Item $target).Length
    if ($size -gt 100000) {
      Write-Host ("  [skip] PDF 已存在 ({0} bytes)" -f $size)
      return
    }
  }
  $before = @{}
  if (Test-Path $Downloads) {
    Get-ChildItem $Downloads -Filter '*.pdf' -File -ErrorAction SilentlyContinue | ForEach-Object { $before[$_.FullName] = $_.LastWriteTimeUtc.Ticks }
  }
  $url = 'https://urlimg.fenbi.com/api/pdf/tiku/xingce/paper/' + $paper.paperId
  $edit = Get-Omnibox
  $vp = $edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
  [void][FenbiWin]::SetForegroundWindow([IntPtr]$script:top.Current.NativeWindowHandle)
  $edit.SetFocus()
  Start-Sleep -Milliseconds 180
  $vp.SetValue($url)
  Start-Sleep -Milliseconds 220
  [System.Windows.Forms.SendKeys]::SendWait('{ESC}')
  Start-Sleep -Milliseconds 120
  $edit.SetFocus()
  Start-Sleep -Milliseconds 150
  [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
  Start-Sleep -Milliseconds 500
  $current = ''
  try { $current = $vp.Current.Value } catch {}
  if ($current -eq $url) {
    $edit.SetFocus()
    Start-Sleep -Milliseconds 250
    $focused = $A::FocusedElement
    if ($null -ne $focused -and $focused.Current.ControlType -eq $CT::Edit -and $focused.Current.ClassName -eq 'OmniboxViewViews') {
      [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
    } else {
      try { $edit.GetCurrentPattern([System.Windows.Automation.LegacyIAccessiblePattern]::Pattern).DoDefaultAction() } catch {}
      Start-Sleep -Milliseconds 250
      $edit.SetFocus()
      Start-Sleep -Milliseconds 150
      [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
    }
  }

  $deadline = (Get-Date).AddSeconds(15)
  $found = $null
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 700
    $pageText = Get-DocumentText
    if ($pageText -match 'badRequest|"status":400') { throw '粉笔 PDF 接口返回 400（该卷 PDF 暂不可下载）' }
    $files = @(Get-ChildItem $Downloads -Filter '*.pdf' -File -ErrorAction SilentlyContinue | Where-Object { -not $before.ContainsKey($_.FullName) })
    if ($files.Count -gt 0) {
      $candidate = $files | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
      # 等文件大小稳定
      Start-Sleep -Milliseconds 900
      $size1 = $candidate.Length
      Start-Sleep -Milliseconds 700
      $candidate.Refresh()
      if ($candidate.Length -eq $size1 -and $size1 -gt 100000) { $found = $candidate; break }
    }
  }
  if ($null -eq $found) { throw "PDF 下载超时：$($paper.source)（检查 Edge 是否弹出多文件下载确认）" }
  Copy-Item -LiteralPath $found.FullName -Destination $target -Force
  $size = (Get-Item $target).Length
  Write-Host ("  [ok] PDF {0} ({1} bytes) <- {2}" -f $paper.pdfFile, $size, $found.Name)
}

$script:pdfFailures = @()
$index = 0
foreach ($paper in $papers) {
  $index += 1
  Write-Host ("[{0}/{1}] {2} (paperId={3})" -f $index, $papers.Count, $paper.source, $paper.paperId)

  $infoUrl = 'https://tiku.fenbi.com/api/xingce/papers/' + $paper.paperId
  $infoText = Save-PaperJson $paper 'info' $infoUrl '"encodeCheckInfo"' 12000
  $info = $infoText | ConvertFrom-Json
  $checkId = [string]$info.encodeCheckInfo
  if ([string]::IsNullOrWhiteSpace($checkId)) { throw "试卷 $($paper.paperId) 未返回 checkId，无法只读导出" }

  $solutionUrl = 'https://tiku.fenbi.com/api/xingce/universal/auth/solutions?type=7&id=' + $paper.paperId + '&checkId=' + [uri]::EscapeDataString($checkId)
  $solutionText = Save-PaperJson $paper 'solutions' $solutionUrl '"solutions"' 30000
  $solution = $solutionText | ConvertFrom-Json
  $solutionCount = @($solution.solutions).Count
  if ($solutionCount -ne [int]$paper.questionCount) {
    throw "试卷 $($paper.paperId) 题量不符：solutions=$solutionCount，sheet=$($paper.questionCount)"
  }

  $keypointUrl = 'https://tiku.fenbi.com/api/xingce/solution/keypoints?ids=' + (($paper.questionIds) -join ',')
  $keypointText = Save-PaperJson $paper 'keypoints' $keypointUrl '[[' 15000

  if (-not $SkipPdf) {
    try { Trigger-PdfDownload $paper } catch { Write-Warning ("PDF 失败：" + $paper.source + " - " + $_.Exception.Message); $script:pdfFailures += @($paper) }
  }
}

Write-Host '[fenbi-export-papers] 全部完成，恢复粉笔目录页…'
try { [void](Navigate-To 'https://www.fenbi.com/spa/tiku/guide/catalog' '专项练习' 12000) } catch {}
Write-Host ('[fenbi-export-papers] done; raw=' + $rawDir + '; pdf=' + $pdfDir)
if ($script:pdfFailures.Count -gt 0) { Write-Host ('[fenbi-export-papers] PDF_FAILED=' + (($script:pdfFailures | ForEach-Object { $_.source }) -join ' | ')) }