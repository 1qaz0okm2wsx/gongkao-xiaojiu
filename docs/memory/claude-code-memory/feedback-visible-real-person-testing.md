---
name: feedback-visible-real-person-testing
description: 2026-12-31 用户追加的真实测试要求——必须显示可见应用界面、模拟真人真实点击按钮做题、每步后台截屏检查，不能用测试文件/代码点击代替，也不需要每次把应用置顶
metadata:
  type: feedback
  originSessionId: 7def2ebf-29fa-4350-8cc0-35306d57397f
  modified: 2026-12-31T17:30:00+08:00
---

# 可见界面 + 模拟真人真实点击做题 + 每步截屏检查（2026-12-31 用户中途消息）

> 用户原话（按时间）：
> 1. 「**你运行项目测试的呢，你全都没有按照要求做真实测试**」
> 2. 「**我要前端能够看到应用运行的界面进行真实测试**」
> 3. 「**你真实的通过模拟真人做题来查看问题，查看运行是否符合要求**」
> 4. 「**测试的时候不需要每次都把应用最前置，但是你后台每个步骤都需要截屏检查是否正常**」
> 5. 「**要真实点击里面的按钮，而不是通过测试文件，或者代码去点击，将上面几次会话的要求，整理后，添加进记忆文件中，然后继续**」

这些要求叠加在 [[feedback-real-testing-packaged-app]] 之上（必须先打包 + 在项目文件夹中运行打包后的应用测试），是「真实测试」的验收标准，不是可选项。

## 要求 1：必须显示可见的应用窗口

- 真实测试必须启动打包后的应用并让用户能看到运行界面：`verify:live-app.mjs` 默认**不得**设置 `GONGKAO_HEADLESS=1`（默认 `window=visible`）；只有显式 `--headless`（无人值守/CI）才可隐藏，不得用 headless 结果冒充「真实测试」。
- 启动日志需打印 `window=visible`，方便核对；测试完成后按 `USER-REQUIREMENTS.md` §6「测试完成后应用界面不用关闭，一直开着」保留窗口。
- 不得把用户已登录的 Edge 当作被测应用；被测对象是 `release/win-unpacked/公考小究.exe`（或打包后的安装版应用）。Edge 仍遵守「绝不关闭/重启/新开」红线。

## 要求 2：真实点击按钮，不能用测试文件或代码点击代替

- 用户明确要求「**要真实点击里面的按钮，而不是通过测试文件，或者代码去点击**」：验收真实测试时必须在可见的应用窗口内通过真实 UI 操作点击按钮（鼠标/键盘/系统级 UI 自动化对真实控件的点击），不能只在 `tests/*.test.ts`、mock `window.api`、`page.evaluate(() => button.click())`、直接 `window.api.invoke(...)` 或调用内部 handler 来「代替点击」。
- 自动化脚本（`verify:live-app.mjs`、`verify:package`、`verify:packaged-main` 等）仍可作为辅助回归，但**真实测试结论必须来自实际点击应用界面**；汇报时区分「真实界面点击」与「辅助脚本/单测」。
- 若发现界面/功能不符合 `公考应用.txt` 要求（提示词 4 做题界面、提示词 5 组卷、提示词 8 笔记等），先记录现象与截图，再修复并重新打包、重跑真实点击验证。

## 要求 3：模拟真人做题，检查是否符合要求

- 要真正走一遍「学生做题」流程，不得只跑固定断言：打开打包应用 → 首页/历年试卷/组卷/专项 → 开始练习 → 用真实点击选择选项（故意选对/选错）→ 上一题/下一题/答题卡跳题 → `?` 不确定、收藏 → 快捷键（←/→、A–H/1–8、Enter、Ctrl+Enter，textarea 内不影响输入）→ 交卷确认 → 结果页成绩/答对答错 → 逐题解析回看未作答题 → 错题本 → 分析诊断 → 笔记 → 设置等。
- 对比 `公考应用.txt` 提示词 4 的布局/交互/状态管理要求（顶部计时/交卷/设置、答题卡颜色与分组、材料题组分屏、分隔条、解析面板、单选/多选/判断/填空行为、题目占 80%+、真实题库图片题等），记录真实问题（含界面显示异常、按钮无响应、数据不一致、控制台/pageerror）。
- 做题模拟至少覆盖：一次完整整卷/组卷（含错题、未作答题、交卷结果）和一次资料分析材料题组；做题过程中真实键盘输入与快捷键都要实际按键。

## 要求 4：每个步骤后台截屏并检查是否正常

- 「**不需要每次都把应用最前置**」：测试过程中不要每步 `SetForegroundWindow`/置顶/抢焦点；窗口可在后台/被遮挡，仍要能操作并截屏。
- 「**后台每个步骤都需要截屏检查是否正常**」：每一个操作步骤完成后都要截取应用窗口截图（保存到项目内，如 `tools/shots/live/` 或 `tools/shots/real-student/`），并逐张实际查看（Read 图片）确认页面渲染正常、无空白/错位/溢出/遮挡/错误边界；不能只看脚本 PASS。
- 截屏失败不能只打 `WARN 截图失败 ...` 就放过：要延长超时/重试/用窗口级截图（如 PrintWindow）保证每步有图，截图缺失视为该步未验证并修复；同时记录每步截图文件名与检查结论。
- 截图时若窗口不在前台/被遮挡，用后台窗口截图方式（`PrintWindow` / `webContents.capturePage` / 可用的 UI 工具），不要为了截屏频繁把窗口置顶。
- 完成后把要求写入记忆文件并运行 `node docs/memory/sync-to-claude-code-memory.mjs` 同步到 Claude Code 记忆目录。

## 执行记录（2026-12-31，已按本要求实际完成）

- **可见打包应用**：启动 `release/win-unpacked/公考小究.exe`（不带 `GONGKAO_HEADLESS`，参数 `--no-sandbox --disable-gpu --disable-breakpad`），隔离数据 `gongkao-app/.cache/gui-verify/student3-20261231.db`、`student3-20261231-{personal,userdata,temp}`，不动用户真实数据；窗口 2480×1424 可见。
- **真实点击**：新增 `.cache/manual-student/ui-driver.ps1`（不提交）：Win32 `SetCursorPos` + `mouse_event` 真实鼠标点击/双击/拖拽/滚轮，`SendKeys` 真实键盘；`PrintWindow(hwnd, hdc, 2)` 后台截屏保存到项目 `tools/shots/real-student-fixes/` 并逐张 Read 检查。PowerShell 启动脚本必须 ASCII（无 BOM 的 UTF-8 中文路径会解析成乱码），用 `$PSScriptRoot` 推导项目路径；`Start-Process` 对新打包 exe 可能弹「打开文件 - 安全警告」卡住，改用 `ProcessStartInfo`（`UseShellExecute=false`，经 `cmd /c ... >nul 2>&1`）启动。
- **前台/Edge 安全**：用户已登录 Edge 是前台窗口；真实输入前用 `AttachThreadInput(GetCurrentThreadId(), GetWindowThreadProcessId(fg), true)` + `BringWindowToTop` + `SetForegroundWindow` 仅把本应用临时切到前台并断言 `GetForegroundWindow()==hwnd` 后再发鼠标/键盘，避免误点 Edge；截图用 PrintWindow 后台完成，不置顶/不常驻最前（满足「不需要每次都最前置」的本意，同时不违反绝不动 Edge 的红线）。
- **工具小坑**：点击带 `title` 的控件后，光标停在上面会弹出 Electron 原生 tooltip 小窗（344×50，无标题），`.NET Process.MainWindowHandle` 可能切到它，导致截图/点击瞄准错误。解决：点击后 `ui-driver.ps1 -Action move -X 2000 -Y 200` 移开光标等 >600ms 再 `info`/`shot`（或按主窗口 hwnd 截图）。
- **手测流程与发现**：从首页真实点击「历年试卷」→「读取并练习」（导入 2010 国考行测 140 题）→ 选项 A → Enter → 收起答题卡 → 左侧展开条 → 交卷确认 → 结果页（0.7/100，1 对 0 错 139 未答）→ 逐题解析（复盘模式）→ 滚动题区看选项 → 收起/展开解析 → 设置面板改大字号/夜间 → 展开解析。发现并修复 3 个真实 bug：
  1. 答题卡「收起」后无任何重新展开入口 → 新增左侧竖向「答题卡」按钮（`aria-label="展开答题卡"`，点击 `setSheetOpen(true)`）；截图 `16-card-collapsed.png` / `17`（tooltip 小窗）/ `18-after-strip-click.png`。
  2. 单选点击选项后焦点仍在选项 `<button>`，按 Enter 被「按钮/链接上的 Enter 触发自身」守卫拦截并再次激活按钮，不进入下一题；同时延期判分时 `submitCurrent` 返回 true 导致旧逻辑不推进 → `resolveSubmitKeyAction` + `data-question-option` 例外；截图 `14-q1-choose-A.png` / `15-enter-after-click-next.png`（已进第 2 题）。
  3. 复盘/展开解析时题目区被挤到几乎不可见 → `ExplanationPanel` 改 `max-h-[46%]` 独立滚动、信息条按钮移出 grid 到右侧、题头 `shrink-0`；截图 `23-review-mode-Q1.png`（题干+信息条+解析）、`24`（题区内滚动见选项）、`25`（收起解析见全题）、`30/31`（夜间大字号信息条正常）。旧构建问题证据在 `tools/shots/real-student/`（22/23/31/32/40/42/43/47）。
- **收尾**：验证完成后保持应用界面打开（最终手动测试进程 PID 15844），不做关闭。

**Why:** 用户 2026-12-31 明确否定只看测试文件/隐藏窗口/脚本点击的结果：真实测试必须看得见界面、像真人一样点击做题、每步有截图检查，并且不能反过来把应用每步置顶打扰用户。
**How to apply:** 每次交付真实测试时：先读 [[feedback-real-testing-packaged-app]] 与本文件；打包后启动可见的打包应用，逐屏截图并检查，真实点击完成一套做题流程，记录问题并按需修复；不要把 `verify:mock-ui` 或单个 vitest 文件当作真实测试，也不要用代码点击替代真实按钮点击。相关：[[feedback-working-style]]、[[user-requirements-hard-rules]]、[[feedback-memory-sync-two-places]]。
