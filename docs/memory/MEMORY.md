# 公考小究 · 长期记忆（整理稿）

> 整理时间：2026-12-30。合并自：GitHub 仓库 `.workbuddy/memory/`（原文件见 `github-workbuddy/`）+ 本地 Claude Code 主开发会话历史（2026-11-27 ~ 2026-12-19，详见 `claude-code/`）+ 2026-12-28 起本次会话确认的事实。
> 需要原文细节时：读 `github-workbuddy/*.md`、`gongkao-app/PROGRESS.md`、`gongkao-app/PITFALLS.md`、`项目现状总览.md`。

## 1. 项目概况

- 正式名称：**公考小究**（2026-11-26 由「公考刷题工作台」改名；旧数据目录 `%APPDATA%/公考刷题工作台` 由主进程 `migrateLegacyUserData()` 首启自动迁移到 `%APPDATA%/公考小究`）。`package.json` name=`gongkao-xiaojiu`，appId=`com.gongkao.xiaojiu`。
- 描述：公考小究 —— 本地离线优先的公考/行测/申论刷题桌面应用（Electron + React + TypeScript 严格模式 + better-sqlite3 + Drizzle；题库以 JSON 文件为真相源）。
- 应用目录：`gongkao-app/`。需求书：`公考应用.txt`（提示词 0–9 均已实现）。
- 进度 / 改进 / 坑：`gongkao-app/PROGRESS.md`、`IMPROVEMENTS.md`、`PITFALLS.md`（每轮必更新）；根目录还有 `PROGRESS.md`、`IMPROVEMENTS.md`、`项目现状总览.md`、`问题清单.md`、`问题追踪.md`、`已完成问题.md`、`README.md`。
- GitHub 仓库：`https://github.com/1qaz0okm2wsx/gongkao-xiaojiu`，默认分支 `main`，当前版本 **v0.7.4**（2026-12-31 发布提交，tag `v0.7.4`）。
  - 2026-12-19 按要求转为 **private**；**2026-12-30 由本次会话改回 public**。
  - Release `v0.7.3`（2026-12-19）资产：`gongkao-xiaojiu-0.7.3-x64-setup.exe`（563.4 MB，安装包）与 `gongkao-xiaojiu-question-bank-v0.7.3.7z`（245.4 MB，题库包）。
  - Release `v0.7.4`（2026-12-31）资产：`gongkao-xiaojiu-0.7.4-x64-setup.exe`（590,920,664 字节，SHA-256 `5558c8a5…a5772dcd`）与 `gongkao-xiaojiu-question-bank-v0.7.4.7z`（257,333,197 字节，SHA-256 `5f83d4ab…e0345ec7`）；`docs/memory/` 60 文件 + `.workbuddy/memory/` 5 文件 + `CLAUDE.md` 全部随 main 上传。上传后 API 核对通过：发布提交 `1a7f9b49`（tag `v0.7.4`），远端 tree 当前 8,400 文件（发布提交时 8,399，后追加核对记录/截图文档提交）与本地 0 差异，Release id `505390895`，安装包资产 id `978191902`、题库资产 id `978210342`（均 `uploaded`，GitHub digest 与本地 SHA-256 一致）。
  - 版本时间线：v0.3.0-test.1（11-27）→ v0.4.0（11-29）→ v0.6.0（12-01）→ v0.7.0（12-03）→ v0.7.1（12-03）→ v0.7.2（12-05）→ v0.7.3（12-19）→ v0.7.4（12-31）。

## 2. 用户硬规则（跨会话反复强调）

- 所有依赖与环境都放项目文件夹内，不影响系统；npm/Electron/构建缓存在 `gongkao-app/.cache`。
- 用户已登录的 Edge 浏览器：**绝不关闭 / 重启 / 新开**，不移动鼠标、不发按键；用 `tools/uia-act.ps1` 走 UIA 读取与点击。
- 不许擅自缩小范围；过程要可见（每个子任务汇报一行；下载时持续显示进度）；交付用结构化表格。
- 数据严禁编造；缺的题目/答案要写进清单文档。
- 任务没完成不许停：上传 / 推送 / 提交 / 下载都要一直跑到全部完成。
- **真实测试（2026-12-31 用户要求）**：必须打包（`npm run package` → `release/`）并在项目文件夹中运行打包后的应用测试（`verify:package` / `verify:packaged-main` / `verify:live:packaged` = `verify-live-app.mjs --exe=release/win-unpacked/公考小究.exe`），不能只跑单个测试文件 / 单个 vitest 文件冒充真实测试；**追加要求（同一轮中途消息）**：必须能看到应用运行界面（可见窗口，默认不要 `GONGKAO_HEADLESS=1`）、通过模拟真人做题检查问题与是否符合要求、**真实点击应用内按钮而不是通过测试文件/代码去点击**、不需要每次都把应用最前置但**每步后台截屏检查是否正常**、测试完成后应用界面不用关闭一直开着。详见 `claude-code-memory/feedback-real-testing-packaged-app.md` 与 `claude-code-memory/feedback-visible-real-person-testing.md`。
- 下载、生成的内容都要放到**项目文件夹**中。
- 个人数据用 JSON 文件存储，位于桌面 `gongkao-xiaojiu` 文件夹（安装后自动创建）；SQLite 仅作运行期中间层 / 缓存。
- 明文存储的安全问题（AI 密钥等）**不处理**（A-14）。
- 多个 GitHub 账号凭据按仓库 owner 隔离（GCM：`1qaz0okm2wsx` 与 `dfghjgf-cloud` 并存，不用删账号）；本仓库用 `1qaz0okm2wsx`。
- 遇到文档说法互相矛盾：列出来给用户裁决（见 `gongkao-app/docs/2026-12-02-变更与文档冲突.md`）。

## 3. 构建与打包（本机实测）

- TEMP/TMP 必须指向项目内（系统 Temp 被拒写，esbuild 报 Access is denied）。
- 构建前先清 `out/`（否则触发 safe-delete 批量删除保护）。
- 测试里不要用 `cpSync(recursive)`（本机 Vitest worker 会直接退出）；用逐文件 `copyFileSync` 的 `copyDirSync`。`.vite/` 已加入 `.gitignore`。
- 打包：`npx electron-builder --win --config electron-builder.yml -c.directories.output=<全新目录名>`（带 `ELECTRON_CACHE=.cache/electron`），再把安装包复制到 `release/`；已生成的 `win-unpacked\resources\app.asar` 会被外部进程占用，旧输出目录不可复用。
- 无交互桌面时 Electron 起不来；界面核验可用 `tools/preview-ui.mjs`（静态服务 + 无头 Edge + 注入 `window.api`，仅 MOCK 回归）；**真实测试（2026-12-31 用户要求）**必须启动打包后的可见应用窗口、用真实鼠标/键盘点击（`.cache/manual-student/ui-driver.ps1` 的 Win32 真实点击 + `PrintWindow` 每步截图检查，输入前 `AttachThreadInput` 临时置前避免误触 Edge；`verify:live-app.mjs` 默认可见窗口，仅显式 `--headless` 才隐藏），测完应用保持打开。
- 四关验证：`npm run typecheck` / `npm test` / `npm run lint` / 构建 必须全绿；但静态四关不是充分条件——`verify:*` 脚本有硬编码断言 / 假阳性历史（断言应从 manifest 动态读取）。
- `.cache` 是临时构建与测试目录（不是应用运行数据；曾膨到 27 GB：`package-out-*` 12 份 ×≈1.8 GB、`verify:live` 每轮 ≈840 MB），已做过治理。

## 4. 数据与题库约定

- 题库目录：`gongkao-app/历年试卷/题库/` 与 `gongkao-app/历年试卷/题库答案及解析/`；结构：行测/申论 → 地区/类别 → 年份 → 每卷一个 JSON。共享/共用试卷写入文档（`共享试卷说明.md` 等）。**PDF：现为 0 个**（v0.7.0 已删；用户 2026-12-03 明确「不需要 PDF 了，只有导出试卷的时候需要」）。
- `.gitignore` 列了 `.cache/`、`历年试卷/题库/申论/`、`历年试卷/题库答案及解析/`、`.workbuddy/`、`.zwork/background/` 等；2026-12-19 用户要求「全部上传到 GitHub 为 0.7.3」时这些文件曾被 `git add -f` 跟踪（`git ls-files -ci` 曾 13,155 个）。2026-12-31 已 `git rm -r --cached` 取消跟踪 20,806 个文件，ignored tracked → **0**，跟踪文件 29,007 → 8,201（暂存未提交；索引备份 `.cache/git-index-before-cleanup-20261231.bin`）；`题库答案及解析/` 2.1GB 重复目录经 SHA-256 逐文件确认后已删除。
- 数据口径：已做用 `ATTEMPTED_SQL`（含申论主观作答）；正确率只在有客观判分的题（judged）上算；错题 = 每题最近一次作答仍错。
- 真相源：JSON/JSONL + manifest 是唯一真相源，DB 是派生/缓存层（seed.db 仅可选加速镜像）；不要上传 userData 真实 DB。
- 历年试卷页面：列表只读 `catalog.json`（不导入）；点某套卷（查看详情/开始练习）时才对该卷 `source:importPapers` 入库；智能组卷/快速练习按需只导入抽中的题（2026-12-02 「打开应用不导入题库」口径）。
- 数据库（内容表与关联）：`questions`、`papers`、`paper_questions`、`answer_records`、`essay_drafts` 等；标准答案只存 `questions.correct_answer` / `explanation`，不按卷复制。
- 粉笔对标资料：`gongkao-app/shared/fenbiTaxonomy.ts`（行测 289 节点四级 + 申论 13 节点）；`tools/shots/edge-uia/` 快照；`tools/pw-capture.mjs`（Playwright + 本机 Edge 无头）。
- 注意：在已登录的粉笔账号下探索时曾误点开 3 场未交卷练习（已告知用户）；登录 Edge 禁止关闭/重启。

## 5. 架构约定

- 新增 IPC 通道五步：`contract.ts` → `schemas.ts` → handler → preload 白名单 → 页面调用。
- 页面结构（2026-12-01 之后）：专题练习=考点目录（模块 → 知识点）；快速练习只能选一个模块；历年中试卷、智能组卷、错题本、练习历史等；详见 `项目现状总览.md`。

## 6. 历史要点与教训

- 2026-11-27：图片必须入题（资料分析/判断推理等缺图题不完整）；国考行测分副省级/行政执法；答案及解析按题库同构目录保存并配 PDF；首次推送 GitHub v0.3.0-test.1。
- 2026-11-28：用真实数据替换虚假数据；单题+套卷数据层分离；修复若干真实运行期问题。
- 2026-11-30：按用户要求把 275 MB 主开发会话整理成 `项目现状总览.md` 与 `公考应用.txt`；只读代码体检（300 测试通过仍有运行期问题：contentPackService provenance key、ComposePage 双开等）。
- 2026-12-02：个人数据改为 JSON 文件（桌面 `gongkao-xiaojiu`）；分数计算机制按卷/模块题量不同；内存占用优化；启动检查数据库不再遮住主界面（右上角进度）。
- 2026-12-03：`.cache` 27 GB 问题归档并治理；错题训练「答对后移出错题本」弹窗 4 处断链修复；`native-setup.mjs` 在受限环境 EPERM 误判 ABI 修复；GitHub 多账号隔离配置；推 v0.7.0、v0.7.1。
- 2026-12-05：对照另一工具（deepseek harness）的会话核查 10 项问题：9 项真实、1 项误报；A-14（明文密钥）按用户决定**不处理**（把不符合要求的改动回退）；新增 `gongkao-app/历年试卷/题库/申论数据修复与缺失清单.md`（1.08 MB）；推 v0.7.2；桌面打 7z 包（源码+说明、拉取脚本）。
- 2026-12-19：核对上传完整性；把 `.cache/`、申论 JSON 与答案镜像等补传入库并发布 v0.7.3（推送不稳定→固定 GitHub IP + 重试）；仓库按要求转私有；补传 `.cache/push-073.log`。
- 2026-12-30（本次会话）：仓库改为 public；在空的项目文件夹中通过 `https://gh-proxy.com` 镜像、10 路并发稀疏克隆（`--depth 1` 浅克隆，29 个分区）拉下 `main` 全部 29,007 个文件（已校验与 HEAD 完全一致）；下载 `gongkao-xiaojiu-question-bank-v0.7.3.7z`（257,333,197 字节，校验通过）到项目根目录；安装包未下载。

## 7. 本机 / 本次会话环境事实

- 项目路径：`C:\Users\lmh12\Desktop\公考小究`，git 浅克隆（`--depth 1`，只有最新 1 个提交），`origin = https://github.com/1qaz0okm2wsx/gongkao-xiaojiu.git`（原经 `gh-proxy.com` 镜像下载，已改回官方地址）。
- 仓库里还有 `.workbuddy/memory/`（5 个文件）与 `.cache/`（大量日志/抓取缓存）等目录；`.zwork/background/` 是后台任务日志。
- Claude Code 项目会话目录：`C:\Users\lmh12\.claude\projects\C--Users-lmh12-Desktop-----\`（3 个会话 jsonl 见 `claude-code/sessions-index.md`；`memory/` 原本为空，**2026-12-30 本会话起写入**：12 篇 Claude Code 格式记忆 + 纯索引 `MEMORY.md`（共 13 个 md，会话启动时自动注入索引）；`docs/memory/` 全量镜像在同级 `…\C--Users-lmh12-Desktop-----\docs-memory\`；同步脚本 `docs/memory/sync-to-claude-code-memory.mjs`，规则见 `claude-code-memory/feedback-memory-sync-two-places.md`）。
- 项目根 `CLAUDE.md`（2026-12-30 新增）：Claude Code 在项目文件夹或其子目录开会话都会加载的入口提示——先读 `docs/memory/USER-REQUIREMENTS.md`、`公考应用.txt` §B、`待完善.md`，并摘要列出长期硬规则与记忆同步命令。
- 记忆文件有两份（两手准备）：项目内 `docs/memory/`（真源、完整版）+ Claude Code `memory/` 目录；**每次上传 GitHub / 改记忆都要跑同步脚本**。Claude Code 格式的 12 篇记忆在 `docs/memory/claude-code-memory/`（索引 `MEMORY.md`）。
- 会话中途消息：Claude Code jsonl 里是 `queue-operation/enqueue` 而非 `type:user`；主会话 160 条人工消息（89 主 + 71 中途）、本次会话 19 条（11 主 + 8 中途）已收进 `claude-code/sessions/<id>/user-messages.md`。
- GitHub 凭据：本机 GCM（`git credential fill`，`host=github.com`、`path=1qaz0okm2wsx/gongkao-xiaojiu`）存有 `1qaz0okm2wsx` 的 PAT（scopes: gist, repo, workflow）。注意：不要用错账号的凭据（`dfghjgf-cloud` 是另一个账号）。
