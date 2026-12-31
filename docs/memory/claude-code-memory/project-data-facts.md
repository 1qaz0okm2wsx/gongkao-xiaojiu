---
name: project-data-facts
description: 公考小究题库与仓库的实测数字（行测/申论卷数题数、0 PDF、schema v16/22 表、测试 98 文件/679 通过、v0.7.4 安装包 590,920,664 字节、106+5 IPC 等），回答数字类问题直接引用
metadata:
  type: project
  originSessionId: 7def2ebf-29fa-4350-8cc0-35306d57397f
  modified: 2026-12-30T11:54:01Z
---

# 公考小究 · 数据与仓库实测数字（2026-12-30 核验 + 2026-12-31 收尾更新，勿编造/勿估算）

## 2026-12-31 收尾 + 真实手测后最新数字
- **测试**：`npm test` 98 文件（95 通过 / 3 跳过），679 通过 / 5 跳过（共 684 用例）；`typecheck` 0、`lint` 0、`build` 通过（最终包重建前已复跑；最终包打包后四关复跑结果见 PROGRESS 新章节）。
- **数据库**：schema **v16**，22 张表（21 业务 + data_meta）+ FTS5 `notes_fts`；新增 `module_daily_stats` 日粒度汇总表（触发器维护，`moduleSummary` 5 万作答 1ms）。
- **仓库**：`git ls-files -ci --exclude-standard` = **0**（原 13,155）；`题库答案及解析/` 2.1GB 重复目录已删除（9,583 文件 SHA-256 全同）；`.cache/git-index-before-cleanup-20261231.bin` 为清理前索引备份；v0.7.4 发布已将全部审计修复、文档与 `docs/memory/` 60 文件 + `.workbuddy/memory/` 5 文件提交到 `main`（未跟踪遗留：`release/` 安装包、`out/`、`.cache/`、`.exe`/`.7z` 等按 .gitignore 不入源码树，安装包与题库 7z 作为 Release 资产上传）。
- **内容包（2026.12.31 重建）**：`fenbi-real-papers` 3,491 题 / 4 片 / 5,386 图；`fenbi-shenlun` 5,943 题 / 60 片 / 5,733 图（申论 495 题解析为显式占位）；`verify:content`、`verify:images` ALL PASS。
- **最终安装包（v0.7.4，2026-12-31 20:50 重建）**：`gongkao-app/release/公考小究-0.7.4-x64-setup.exe` **590,920,664 字节**（SHA-256 `5558c8a5c75e1ca7a6fec63481cd4305952c84d808f0c33ac149dae2a5772dcd`；GitHub Release 资产名 `gongkao-xiaojiu-0.7.4-x64-setup.exe`）+ `win-unpacked`（含两个内容包：100M + 684M）；`verify:package` 13/13、`verify:packaged-main` 22/22、`verify:live:packaged` **42/44 passed，2 skipped，0 failed（window=visible，app:info 0.7.4）**；`verify:ui` **42/44 passed 2 skipped 0 failed（window=visible）**；`verify:source`/`verify:content`/`verify:images` ALL PASS；`verify:highlight`/`verify:splitter` PASS；`verify:mock-ui` **25/25 ALL PASS**；`verify:all-buttons` **MOCK ALL PASS**（15 页 / 1049 次点击 / 0 pageerror / 0 console.error / 0 未声明 IPC）；`verify:recovery` **12/12 ALL PASS**（更新脚本匹配 F19-27 行内 notice；无头截图 2 条 WARN 仅诊断）。
- **GitHub v0.7.4 发布（2026-12-31）**：仓库 `1qaz0okm2wsx/gongkao-xiaojiu` public，`main` + tag `v0.7.4`；Release `https://github.com/1qaz0okm2wsx/gongkao-xiaojiu/releases/tag/v0.7.4`，资产 `gongkao-xiaojiu-0.7.4-x64-setup.exe`（590,920,664 字节）与 `gongkao-xiaojiu-question-bank-v0.7.4.7z`（257,333,197 字节，SHA-256 `5f83d4ab4dba2ae6305848313e1f426adae8ccdb278fe90bb49e4812e0345ec7`；`tools/question-bank-manifest.json` 已更新 0.7.4/v0.7.4）。**记忆文件完整上传**：`docs/memory/` 全部 60 个文件 + `.workbuddy/memory/` 5 个原始记忆 + `CLAUDE.md`/根文档均随 main 提交；Claude Code 记忆目录仍同步（13 个 md + docs-memory 60 文件镜像）。**上传后 API 核对通过**：发布提交 `1a7f9b49c24520dc642e775e2185be77f5805fd5`（`main` 与 tag `v0.7.4` 均指向它；之后仅追加核对记录文档提交到 `main`，tag 不动）；远端递归 tree 未截断，发布提交 `1a7f9b49` 时 8,399 个 blob，追加核对记录与最终打开截图 2 个文档提交后 8,400 个 blob，均与本地 `git ls-tree -r HEAD` 逐文件比对 only_local 0 / only_remote 0 / different 0，`docs/memory/` 60、`.workbuddy/memory/` 5、`tools/shots/` 287，`.cache`/`release`/`out`/`node_modules`/`.exe`/`.7z` 0 个；Release id `505390895`（draft false、prerelease false，published 2026-12-31T13:23:08Z）；安装包资产 id `978191902`，590,920,664 字节，state `uploaded`，GitHub digest `sha256:5558c8a5c75e1ca7a6fec63481cd4305952c84d808f0c33ac149dae2a5772dcd` 与本地一致；题库资产 id `978210342`，257,333,197 字节，state `uploaded`，GitHub digest `sha256:5f83d4ab4dba2ae6305848313e1f426adae8ccdb278fe90bb49e4812e0345ec7` 与本地/manifest 一致。日志 `.cache/verify-remote-074.log`、`.cache/verify-asset-digest-074.log`。
- **可见界面真实点击手测（2026-12-31，用户新要求）**：打包 exe 可见窗口 + 隔离数据 `gongkao-app/.cache/gui-verify/student3-20261231.db`，用 `.cache/manual-student/ui-driver.ps1` 真实鼠标/键盘操作、每步 `PrintWindow` 截图并逐张检查；旧构建截图在 `tools/shots/real-student/`，修复后构建截图在 `tools/shots/real-student-fixes/`（10~31）。手测发现并修复 3 个产品问题：① 答题卡收起后无法重新展开 → 左侧新增「答题卡」展开条；② 单选点击选项后焦点在选项按钮上导致 Enter 触发按钮自身、不进入下一题 → 新增 `resolveSubmitKeyAction` + `data-question-option` 例外；③ 复盘/展开解析把题目区挤到不可见 → `ExplanationPanel` 改为 `max-h-[46%]` 独立滚动、按钮移出 grid、题头 `shrink-0`。另修 `UserDataConflictBanner` 对异常空响应崩溃（`status.conflict == null`）并补 preview-ui MOCK `userdata:conflictStatus`（`verify:mock-ui` 25/25 恢复）；`verify-recovery.mjs` 跟进 F19-27 行内 notice。
- **打包真实测试修复（2026-12-31 早先）**：① F19-22 错题弹窗显式 `autoCloseSeconds: 0`（`confirmDialog` 默认 12 秒自动取消）；② 源站 `.bmp` 图片误标 `Content-Type: image/jpeg` → `sniffImageMime` 按 magic 识别 `image/bmp`、`AssetStore.dataUri()` 读字节复核自愈旧缓存、`MarkdownView` 放行 `image/bmp` 并把旧错标 `data:image/{jpeg,png,webp,gif};base64,Qk[0-3]` 归一化为 `image/bmp`；新增 4 例单测（`tests/sourceLibrary.test.ts` +2、`tests/renderer/markdownView.test.ts` +2）；`verify-live-app.mjs` 图片题优先挑 BMP 题。测试数 677→679（`shortcuts.test.ts` +1 至 8 例、`f19Wiring.test.ts` +1 至 22 例）。
- **真实测试要求**：见 [[feedback-real-testing-packaged-app]] 与 [[feedback-visible-real-person-testing]]（必须打包 + 项目文件夹运行打包应用 + 可见窗口 + 模拟真人真实点击 + 每步截图检查）。

## 题库源数据（`gongkao-app/历年试卷/题库/`；`题库答案及解析/` 已于 2026-12-31 删除）
- **行测**：7,474 套试卷 / **887,538 题位**；`题库/行测/` 7,651 个 paper JSON + `catalog.json` = 7,652 文件；其中 768 套「真实」+ 6,706 套「模拟」。
- **申论**：1,652 套 / **5,962 题位**；1,933 个 JSON；申论「空解析」496 题位 / 495 题（已登记 `tools/verify-source-known-gaps.json` 基线）。
- **答案及解析镜像**：原与 `题库/` 逐字节相同（SHA-256 比对 9,583 个文件，diff=0），2026-12-31 删除释放约 2.1GB；`.gitignore` 整目录忽略。
- **PDF：0 个**（v0.7.0 已删；用户 2026-12-03：「不需要 PDF 了，只有导出试卷的时候需要」）。
- 目录结构：行测/申论 → 地区/类别 → 年份 → 每卷一个 JSON；共享卷有说明文档（`共享试卷说明.md` 等）。
- 数据口径：已做 = `ATTEMPTED_SQL`（含申论主观作答）；正确率只在有客观判分（judged）的题上算；错题 = 每题最近一次作答仍错。
- 真相源：JSON/JSONL + manifest 是唯一真相源；SQLite 是派生/缓存层（见 [[user-requirements-hard-rules]] 个人数据方案 A）；不要上传 userData 真实 DB。

## 仓库卫生（`git ls-files -ci` 等实测）
- 2026-12-31：已 `git rm -r --cached` 取消跟踪 20,806 个文件（`.cache` 9,273 / `.workbuddy` 5 / `.zwork` 12 / `题库/申论` 1,933 / `题库答案及解析` 9,583）；ignored tracked 从 13,155 → 0（原因为 2026-12-19 `git add -f` 提交）；工作树保留非重复文件（申论源 JSON 仍在本地，`.cache` 仍在本地）；暂存未提交。
- `.gitignore` 现整目录忽略 `.cache/`、`历年试卷/题库/申论/`、`历年试卷/题库答案及解析/`、`.workbuddy/`、`.zwork/background/` 等，与跟踪状态一致。
- 无 `tools/fenbi-ref`、无 `tools/7zip`（本克隆不存在，V8-1/V8-2 无法验证；打包/验证用 `node_modules/7zip-bin/win/x64/7za.exe`）。
- `.cache` 是临时构建/测试目录，曾膨到 27 GB，已治理；2026-12-31 内容包构建在 `历年试卷/题库/.build`（1.2GB，含 783MB 发布包），`.build` 被 `.gitignore` 忽略即可重建。
- 渲染层已分包：`App.tsx` 路由 lazy + `manualChunks`（vendor-react/charts/katex/editor/markdown/virtuoso），主入口约 193kB。

## IPC 通道（实测计数）
- **106 个 invoke 通道 + 5 个事件通道**；`contract.ts` / `schemas.ts` / handlers / preload 各 106 个；新增 `source:cancelImport`、用户数据冲突 2 个等（2026-12-30 审计修复）。
- 5 步新增通道：contract.ts → schemas.ts → handler → preload 白名单 → 页面调用。

## GitHub 仓库与发布
- `https://github.com/1qaz0okm2wsx/gongkao-xiaojiu`，仅 `main` 分支，当前版本 **v0.7.4**（2026-12-31 发布提交，tag `v0.7.4`；上一版 `ed8ac14a` v0.7.3 2026-12-19）。仓库 public（v0.7.4 发布时保持 public）。
- Release `v0.7.3` 资产：`gongkao-xiaojiu-0.7.3-x64-setup.exe`（563.4 MB，安装包，**不下载**）与 `gongkao-xiaojiu-question-bank-v0.7.3.7z`（245.4 MB；已下载到项目根，257,333,197 字节，校验通过）。
- 版本时间线：v0.3.0-test.1（11-27）→ v0.4.0（11-29）→ v0.6.0（12-01）→ v0.7.0（12-03）→ v0.7.1（12-03）→ v0.7.2（12-05）→ v0.7.3（12-19）。
- gists 0、issues 0、其它分支无。

## Claude Code 会话数据（`C:\Users\lmh12\.claude\projects\C--Users-lmh12-Desktop-----\`）
- `67c24734-…jsonl`：288,505,919 字节（288 MB），Nov 27–Dec 20，149,892 行，23 个去重压缩摘要（28 条记录），**160 条人工消息 = 89 条主消息 + 71 条〔中途〕消息**（原始候选中 type:user 103 条、queue-operation enqueue 77 条，过滤掉命令/续接等后的最终数）；整理稿 `user-messages.md` 共 53,436 字符。
- `3574bdd1-…jsonl`：1.2 MB，Nov 29–30，2 条人工消息（0 中途）。
- `7def2ebf-…jsonl`（本次会话）：2026-12-28 起，核验时约 11.9 MB 且仍在增长，**19 条人工消息 = 11 条主消息 + 8 条中途消息**（44,193 字符），1 个压缩摘要（2026-12-30 10:54）。
- 子目录 `subagents/`（43 文件/91 MB 主会话；52 文件/48 MB 本次）、`workflows/`、`tool-results/`（未复制原文，仅索引）；`memory/` 目录原本为空（2026-12-30 本会话起写入）。

**Why:** 报告与旧文档的数字大面积过期（7.4），这些是核验后的准确口径。
**How to apply:** 回答涉及数量的问题先查本文件或 `待完善.md`；不确定就写「未验证」不要估算。
