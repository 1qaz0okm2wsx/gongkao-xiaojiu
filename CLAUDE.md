# 公考小究 · Claude Code 项目入口（CLAUDE.md）

> 本文件是给 Claude Code 的入口提示：只要在 `C:\Users\lmh12\Desktop\公考小究`（含子目录）打开会话都会被加载。
> 用户的完整要求：`docs/memory/USER-REQUIREMENTS.md`；长期记忆索引：`docs/memory/MEMORY.md`；Claude Code 格式记忆：`docs/memory/claude-code-memory/`（同时已同步到 `C:\Users\lmh12\.claude\projects\C--Users-lmh12-Desktop-----\memory\`，会话启动时会自动注入其 `MEMORY.md`）。

## 每次开工前先读

1. `docs/memory/USER-REQUIREMENTS.md` —— 用户要求全集（§1 总纲 / §2 铁律 B1–B34 / §3 功能口径 / §4 会话追加要求（按时间，含中途消息）/ §5 不处理事项 / §6 协作方式 / §7 检查清单）。
2. `公考应用.txt` §B 工程铁律（B1–B34，改代码前必读）+【2026-12-02 追加需求 / 当前口径】。
3. `待完善.md` 的「核验结论总览」与 §8 建议修复顺序 —— 2026-12-30 对 2026-12-20 审计报告 182 条的逐条核验：**136 确认 / 37 部分属实 / 7 证伪 / 2 无法验证**；P0-4 已降级，❌ 的 7 条别当问题修。
4. `gongkao-app/PROGRESS.md`、`PITFALLS.md`、`IMPROVEMENTS.md`（最近状态与踩坑）；口径冲突看 `gongkao-app/docs/2026-12-02-变更与文档冲突.md`（冲突 10「出题难度」待用户裁决）。

## 用户长期硬规则（摘要，以 USER-REQUIREMENTS.md 为准）

- **先核实、先说明、再动手**：问题要先确认「真实存在」并告诉用户是怎么回事（不是让你直接改）；提问类消息先回答，不要直接改代码。
- **用户说不处理的不要碰**：明文存储安全问题（A-14）、按正确率自动组题（A-19）、PDF（不需要）、Electron 沙箱（`sandbox:false`）、背题模式/情绪化（已取消）、地区题库、查看详情提前导入整卷（不是问题）、隐藏路由（暂保留）。详见 §5 与 `docs/memory/claude-code-memory/user-excluded-items.md`。
- **不缩小范围、任务没完成不许停**；「先把之前的全部做完再做新需求」；数据严禁编造，所有数字来自真实统计；缺的写清单文档；交付用中文表格。
- **全程自动，不要让用户操作**：不弹 GitHub 登录框、不打印令牌；本机凭据用 `git credential fill` 读取（`username=1qaz0okm2wsx` + `path=1qaz0okm2wsx/gongkao-xiaojiu`，**不带 `.git`**；方法见 `docs/memory/claude-code-memory/feedback-github-credentials-and-pull.md`）；GitHub 凭据按仓库 owner 隔离（本仓库 `1qaz0okm2wsx`，另一个 `dfghjgf-cloud` 不要删）。
- **下载/克隆走 `https://gh-proxy.com` 镜像**、并发、显示进度；下载物放项目文件夹；**不下载安装包 .exe**（只下题库 7z 等）。
- **Edge 浏览器已被用户登录**：绝不关闭 / 重启 / 新开；不移动鼠标、不发按键；需要 UI 用 `tools/preview-ui.mjs` / `tools/pw-capture.mjs` 无头方式或 `tools/uia-act.ps1`。
- **环境与依赖全在项目内**：TEMP/TMP、ELECTRON_CACHE、ELECTRON_BUILDER_CACHE 指向 `gongkao-app/.cache`；构建前清 `out/`；打包输出固定 `release`；安装包从纯英文父目录启动；启动 Electron 前清 `ELECTRON_RUN_AS_NODE`。
- **验证**：改完必须过 `npm run typecheck`、`npm test`、`npm run lint`、构建（在 `gongkao-app/` 下）；界面改动加 `verify:ui`；出包加 `verify:package` + `verify:packaged-main`；**真实测试必须打包并在项目文件夹中运行打包后的应用测试（`npm run package` 后跑 `verify:package` / `verify:packaged-main` / `verify:live:packaged`），不能只跑单个测试文件**（2026-12-31 用户要求，详见 `docs/memory/claude-code-memory/feedback-real-testing-packaged-app.md`）；**真实测试追加要求（2026-12-31）**：必须让用户看到应用运行界面（默认可见窗口，不 `GONGKAO_HEADLESS=1`）、用真实点击操作应用内按钮（不能用测试文件/代码点击或直接 IPC 调用代替）、模拟真人完整做题并对照 `公考应用.txt` 检查问题、每一步后台截屏并检查是否正常、不需要每步把应用置顶、测完应用界面不关闭（详见 `docs/memory/claude-code-memory/feedback-visible-real-person-testing.md`）；每轮更新 `PROGRESS.md` / `PITFALLS.md` / `IMPROVEMENTS.md`（+ `待完善.md` 勾掉已完成项）。
- **并行**：可多开子智能体并行，**最多 3 个**（一个结束可再补到 3 个）；不要用慢的 Workflow 界面。
- **发布**：版本号、tag、Release（安装包 + 题库 7z）、上传完整性检查；上传/推送/提交要跑到全部完成；仓库可见性按用户最新指示（2026-12-30 为 public；用户说过「上传成功后把项目变成不公开」的场景另行确认）。

## 记忆同步（两手准备，必须遵守）

- 真源：`docs/memory/`（`USER-REQUIREMENTS.md`、`MEMORY.md`、`claude-code-memory/`、`github-workbuddy/`、`claude-code/`）。
- Claude Code 自动记忆目录：`C:\Users\lmh12\.claude\projects\C--Users-lmh12-Desktop-----\memory\`（12 篇记忆 + 纯索引 `MEMORY.md`；会话启动自动注入索引）。
- **改了 `docs/memory/` 的任何文件、或准备上传 GitHub 前/后，运行**：
  `node docs/memory/sync-to-claude-code-memory.mjs`
  （把 `claude-code-memory/*.md` 复制到 `…\memory\`，把 `docs/memory/` 全量镜像到 `…\C--Users-lmh12-Desktop-----\docs-memory\`，并清理旧位置 `…\memory\docs-memory\`）。
- 若在 Claude Code 记忆目录新增/修改了记忆，先同步回 `docs/memory/claude-code-memory/` 再跑脚本；记忆要**去重但写详细**（路径、数字、原话都保留），让任何模型都看得懂。
- 更多来源与重抽方法：`docs/memory/claude-code-memory/reference-memory-sources.md`。

## 当前状态与待办（2026-12-31，v0.7.4 已发布）

- 仓库 `C:\Users\lmh12\Desktop\公考小究`，版本 **v0.7.4**，应用在 `gongkao-app/`；`verify:ci` 全绿（typecheck 0 / lint 0 / `npm test` 679 passed / 98 文件：95 passed、3 skipped；5 skipped；684 用例 / build 通过）。
- 最终安装包 `release/公考小究-0.7.4-x64-setup.exe`（590,920,664 字节，SHA-256 `5558c8a5c75e1ca7a6fec63481cd4305952c84d808f0c33ac149dae2a5772dcd`）；`verify:package` 13/13、`verify:packaged-main` 22/22、`verify:live:packaged` 42/44 passed 2 skipped 0 failed（window=visible，app:info 0.7.4）；GitHub Release `v0.7.4` 上传安装包 `gongkao-xiaojiu-0.7.4-x64-setup.exe` 与题库包 `gongkao-xiaojiu-question-bank-v0.7.4.7z`。
- 本会话已完成 `待完善.md` 全部代码/文档修复（P0/S/F/P2/V/Q-1~Q-4/§7）与可见界面真实点击手测（发现并修复答题卡展开 / Enter 下一题 / 复盘解析布局 3 个 bug）；仅余 Q-6 环境说明与 Q-9 客观数据/外部限制。
- 记忆文件：`docs/memory/`（60 文件，含 `claude-code-memory/`）与 `.workbuddy/memory/`（5 文件）均已随仓库上传 GitHub；并已 `node docs/memory/sync-to-claude-code-memory.mjs` 同步到 Claude Code 记忆目录（13 个 md + docs-memory 全量镜像 60 文件）。
