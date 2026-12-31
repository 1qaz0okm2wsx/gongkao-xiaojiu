---
name: project-status-and-backlog
description: 公考小究状态：2026-12-30 审计 182 条逐条核验（136 确认/37 部分/7 证伪/2 无法验证）；2026-12-31 已修复 P0/S/F/V/P2/Q-1~Q-4/§7 + 真实手测修复 3 个产品 bug + 发布 v0.7.4（590,920,664 字节，记忆文件全部上传 GitHub）；仅余 Q-6/Q-9 非代码限制
metadata:
  type: project
  originSessionId: 7def2ebf-29fa-4350-8cc0-35306d57397f
  modified: 2026-12-30T11:54:01Z
---

# 公考小究 · 项目状态与待办（2026-12-30 核验，2026-12-31 修复完成更新）

## 2026-12-31 最新状态（以此为准）
- 已按用户 `/goal` 与 2026-12-31 中途要求完成审计修复：P0-1~P0-5、S-1~S-11（S-2 按用户口径不处理）、F-1~F-19、P2 第一~三批、V-1~V-8、Q-1~Q-4、§7.1–§7.7；新增 schema v16 `module_daily_stats`、i18n、快捷键配置、无障碍收尾、`lib/autoFinish.ts`。
- 四关：typecheck 0 / `npm test` 98 文件 **679 通过** 5 跳过（684 用例）/ lint 0 / build 通过。
- 内容包与最终安装包（**v0.7.4**，2026-12-31 20:50 重建）：`release/公考小究-0.7.4-x64-setup.exe` **590,920,664 字节**（SHA-256 `5558c8a5c75e1ca7a6fec63481cd4305952c84d808f0c33ac149dae2a5772dcd`；Release 资产名 `gongkao-xiaojiu-0.7.4-x64-setup.exe`）+ win-unpacked（含两包）；`verify:source` / `verify:content` / `verify:images` ALL PASS；`verify:package` 13/13、`verify:packaged-main` 22/22、`verify:live:packaged` **42/44 passed 2 skipped 0 failed（window=visible，app:info 0.7.4）**、`verify:ui` 42/44 passed 2 skipped 0 failed（window=visible）；`verify:mock-ui` **25/25**；`verify:all-buttons` **MOCK ALL PASS**（15 页 / 1049 次点击 / 0 pageerror / 0 console.error / 0 未声明 IPC）；`verify:highlight` / `verify:splitter` PASS；`verify:recovery` **12/12**（脚本改为匹配行内 notice；无头截图 2 条诊断 WARN）。
- GitHub 发布（2026-12-31）：`main` + tag `v0.7.4` 已推送，Release `https://github.com/1qaz0okm2wsx/gongkao-xiaojiu/releases/tag/v0.7.4`，资产 `gongkao-xiaojiu-0.7.4-x64-setup.exe` + `gongkao-xiaojiu-question-bank-v0.7.4.7z`（257,333,197 字节，SHA-256 `5f83d4ab…e0345ec7`）；`docs/memory/` 60 文件 + `.workbuddy/memory/` 5 文件 + `CLAUDE.md` 等全部随 main 上传；仓库 public。上传后已核对：发布提交 `1a7f9b49`（tag `v0.7.4`），远端 tree 当前 8,400 文件（发布提交时 8,399，后追加核对记录/截图文档提交）与本地 0 差异，Release id `505390895`，两资产 state `uploaded`、GitHub digest 与本地 SHA-256 一致（安装包 590,920,664 字节 `5558c8a5…a5772dcd`；题库 257,333,197 字节 `5f83d4ab…e0345ec7`）。
- §7.1 2.1GB 重复 `题库答案及解析/` 已删除；§7.2 `git rm -r --cached` 20,806 文件（ignored tracked 0，索引备份 `.cache/git-index-before-cleanup-20261231.bin`）已在 v0.7.4 提交中完成清理；当前 `main` 已包含全部修复与文档/记忆文件（尚未推送的新增只可能是后续会话改动）。
- 剩余：Q-6 构建 TEMP 环境说明、Q-9 客观数据/外部限制（2027 申论缺失、PDF 不保留、NSIS 中文目录、Ollama 实机）；无未完成代码待办。
- 可见界面真实点击手测（2026-12-31）：打包 exe 可见窗口、OS 级鼠标/键盘真实点击、每步 PrintWindow 截图逐张检查；发现并修复 3 个手测 bug（答题卡收起后无展开入口、点选项后 Enter 不下一题、复盘解析挤压题目区）+ UserDataConflictBanner 空响应崩溃与 mock MOCK 缺少 userdata:conflictStatus（导致 verify:mock-ui 全挂）；截图证据 `tools/shots/real-student/`（旧构建）与 `tools/shots/real-student-fixes/`（修复后构建）；测试完成后手动测试应用保持打开（PID 15844，隔离库 `student3-20261231.db`）。
- 打包真实测试发现并修复 2 个 bug（2026-12-31 早先）：F19-22 错题弹窗 `autoCloseSeconds: 0`；源站 `.bmp` 误标 `image/jpeg` → 按 magic 识别 `image/bmp` + `dataUri()` 字节复核 + `MarkdownView` 放行 bmp/旧错标归一化（4 例新单测）；测试 677→679（Enter 语义 + 手测布局回归断言）。
- 用户新要求（2026-12-31）：真实测试必须打包并在项目文件夹运行打包应用测试（见 [[feedback-real-testing-packaged-app]]）；可见窗口 + 真实点击 + 模拟真人做题 + 每步截图检查（见 [[feedback-visible-real-person-testing]]）。

## 历史：当前基线（2026-12-30 核验时点）
- 仓库 `C:\Users\lmh12\Desktop\公考小究`，commit `ed8ac14a`（v0.7.3，2026-12-19），浅克隆 `--depth 1`；应用在 `gongkao-app/`。
- 四关基线（`待完善.md` §1，报告实测）：`typecheck` 0 错误 / `lint` 0 错误 0 警告 / `test` **428 通过 / 60 文件（5 skipped）** / `build` 通过（渲染层产物 2.83 MB 单文件）；但「四关全绿 ≠ 没问题」，问题在语义层与验证体系（`verify:ui` 等跑在假 IPC 上，从未启动真 Electron —— V-1~V-6）。
- 2026-12-28 → 12-30 只读分析阶段未改代码；2026-12-31 已全部进入修复并完成（见上）。

## 待完善.md（项目根，194,559 字节，1,924 行）
结构：§核验结论总览 → 非「✅」条目一览 → 对抗复核（P0 与 S 条目）→ 报告全文（原样收录第 0–9 章，未删减）→ 每条后附核验块（行号、证据、判定）。

**核验对象**：用户 2026-12-20 粘贴的《公考小究 · 项目待办与缺陷审计报告》182 条声称。方法：20 个并行子智能体（16 核验组 + 4 对抗复核组）+ 脚本机械核对（IPC 通道计数、`git ls-files`、`git count-objects`、全量源数据扫描、SQLite 探针、9,583 文件 SHA-256 比对）。

| 分区 | 条目数 | ✅ 确认 | ◐ 部分 | ❌ 证伪 | ❓ 无法验证 |
|---|---:|---:|---:|---:|---:|
| §1 基线 BASE-1~5 | 5 | 3 | 2 | 0 | 0 |
| §2 P0（会丢数据/不可用） | 5 | 4 | 1 | 0 | 0 |
| §3 S 安全（P1） | 11 | 10 | 1 | 0 | 0 |
| §4 F-1~F-18 功能缺口 | 18 | 16 | 2 | 0 | 0 |
| §4 F-19 其余功能缺口 | 27 | 22 | 5 | 0 | 0 |
| §5 V 验证体系/数据管线/工具链 | 25 | 21 | 2 | 0 | 2 |
| §6 P2/P3 健壮性与一致性 | 72 | 45 | 20 | 7 | 0 |
| §7 工程与仓库卫生 | 19 | 15 | 4 | 0 | 0 |
| **合计** | **182** | **136** | **37** | **7** | **2** |

- **❓ 无法验证**：V8-1（`tools/fenbi-ref` 不存在于本克隆）、V8-2（`tools/7zip` 不存在于本克隆）。
- **❌ 证伪 7 条**：P2-15、P2-16、P2-17、P2-29 等（详见 `待完善.md` 总览表）；报告 9.2 另有 4 条被撤回的结论（草稿纸缺擦除、编辑器缺保存前校验、textDiff 死代码、includeOriginal 死循环 —— 均不成立）。
- **裁定**：P0-4「450 套卷无法导入」经核验**不成立**（当前 0 套受影响，机制是空题干 throw 的潜在风险，G2 判 ◐、R-G2 判 ❌）→ 降为低优先级防御性加固（空题干/空解析改「跳过单题 + 警告」）；S-7 的「安全副本丢失 WAL」需限定在 close 未完成/另有连接场景。报告称的「103 通道」应为 **102 个 invoke 通道 + 5 个事件通道**。

## 确认成立的 P0（第一批修复候选，等用户发话才动）
- **P0-1** 申论 `external_id` 命名空间错位 → 回源修复全链路失效 + 13 个 id 与行测撞车覆盖。
- **P0-2** 申论索引存「申论相对路径」，回源却按「行测根目录」解析。
- **P0-3** `mergeDuplicates` 删题不写墓碑 → 合并掉的重复题下次导入即复活（补 `rememberDeletedQuestions`，1 行）。
- **P0-5** `wrong_book_overrides` 恢复触发外键违例 → 整个个人数据恢复全盘回滚（改走 `mappedQuestion()`）。
- P0-4 降级（见上）。

## 确认成立的 S（安全，P1；但注意 A-14 明文存储用户说不处理）
- S-1 明文 HTTP 守卫可被公网域名绕过；S-2 safeStorage 不可用静默明文（→ 用户裁定不处理，见 [[user-excluded-items]]）；S-3 `manifest.packId` 路径穿越；S-4 SSRF 守卫可被 IPv4-mapped IPv6 十六进制绕过；S-5 CSV 公式注入；S-6 恢复后 SQLite 与桌面 `user-data` 真源脱节；S-7 恢复安全副本丢 WAL + 替换非原子；S-8 `source:setRoot` 任意目录；S-9 AssetStore 任意本地文件读；S-10 导入 OOM；S-11 日志被跟踪。

## 主要 F / V 类（详见原文）
- F-1 11 个零入口 IPC 通道；F-2 4 个组件未挂载（3 个功能区不可达）；F-3 TipTap 富文本笔记未实现；F-4 分析页两卡片无视时间筛选；F-5 `subModuleCounts` 被组卷引擎忽略；F-6 AI 优化选题名不副实；F-8 `moduleGoalGaps` 为申论伪造目标；F-9 延期判分真题卷可能 0 分；F-10 base64 图片写进桌面个人数据 JSON；F-11 内容包导入不原子；F-12 最大导入路径是同步版；F-13 申论组卷忽略筛选；F-14 专题题库恒为 0；F-17/F-18 AI 无成本控制/重试无退避。
- V-1 `verify:ui` 25/25 跑在假 IPC；V-2 `verify:all-buttons` mock 点击；V-3 `verify-live-app` 恒走降级分支；V-4 备份恢复只验按钮；V-5 打包验证不安装不启动；V-7 数据管线静默截断（exit 0 但没做完）。
- §7 仓库卫生：`题库答案及解析/` 与 `题库/` 逐字节重复（~2.09 GB）；`.gitignore` 与 git 实际矛盾（13,155 个「该忽略」文件被跟踪）；渲染 bundle 2.83 MB 未分包；文档数字大面积过期。

## §8 建议修复顺序（核验后注：基本适用）
1. 数据安全：P0-3 → P0-5 → P0-4（降级）→ P0-1+P0-2（一次 schema 改动加 `subject` 列解两处）。
2. 安全：S-1、S-2（按用户口径不处理）、S-3、S-4、S-5、S-6、S-7。
3. 把已完成功能接上界面：F-2 一次接线恢复 4 个功能区 → F-1 → F-4/F-5/F-6/F-8/F-10/F-14。
4. 文档与仓库卫生：7.1、7.2、7.4、V-1~V-6、7.3。

## 下一步（等用户指示）
- 用户大概率会要求按「待完善.md」逐条「核实 → 修复 → 四关 + verify → 更新 PROGRESS.md/PITFALLS.md/IMPROVEMENTS.md」。动手前重读 `公考应用.txt` §B 与 [[user-requirements-hard-rules]]；修复必须符合用户要求（如明文存储不处理、不缩小范围）。
- 修复顺序与是否只做某几批，以用户最新指令为准。

**Why:** 下次会话需要在没有上下文时知道「项目停在哪、报告可信度如何、哪些是误判」。
**How to apply:** 回答项目问题或开始修复前读本文件 + `待完善.md` 总览表 + `USER-REQUIREMENTS.md`。参见 [[project-data-facts]]、[[project-environment-and-build]]。
