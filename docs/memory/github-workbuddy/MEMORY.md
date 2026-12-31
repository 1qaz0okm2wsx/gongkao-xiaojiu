# 公考小究 · 项目长期备忘

## 项目
- 项目正式名称：**公考小究**（2026-11-26 由「公考刷题工作台」改名；旧数据目录 `%APPDATA%/公考刷题工作台` 由主进程 `migrateLegacyUserData()` 首启自动迁移到 `%APPDATA%/公考小究`）。package.json name=`gongkao-xiaojiu`，appId=`com.gongkao.xiaojiu`。
- 应用目录：C://Users//lmh12//Desktop//公考小究//gongkao-app（Electron + React + TS 严格模式 + better-sqlite3 + Drizzle）。
- 需求书：C://Users//lmh12//Desktop//公考小究//公考应用.txt（提示词 0–9 均已实现）。
- 进度 / 改进队列：gongkao-app/PROGRESS.md、IMPROVEMENTS.md（每轮必须更新）。
- GitHub 备份仓库：`https://github.com/1qaz0okm2wsx/gongkao-xiaojiu`；v0.3.0-test.1 预发布标签与 Release 已推送（2026-11-27）。

## 硬规则（用户反复强调）
- 所有依赖与环境都放项目文件夹内，不影响系统；npm/Electron/构建缓存在 gongkao-app/.cache。
- 用户已登录的 Edge 浏览器：**绝不关闭 / 重启 / 新开**，不移动鼠标不发按键；用 tools/uia-act.ps1 走 UIA 读取与点击。
- 不许擅自缩小范围；过程要可见（每个子任务汇报一行）；交付用结构化表格。
- 数据严禁编造。

## 构建与打包（本机实测）
- TEMP/TMP 必须指向项目内（系统 Temp 被拒写，esbuild 报 Access is denied）。
- 构建前先清 out/（否则触发 safe-delete 批量删除保护）。
- 测试里不要用 `cpSync(recursive)`：本机 Vitest worker 会直接退出（8 用例未执行）；用逐文件 `copyFileSync` 目录复制。`.vite/` 已加入 `.gitignore`。
- 打包：npx electron-builder --win --config electron-builder.yml -c.directories.output=<全新目录名>（带 ELECTRON_CACHE=.cache/electron），再把安装包复制到 release/；任何已生成的 win-unpacked\resources\app.asar 很快会被外部进程占用，旧输出目录不可复用。
- 无交互桌面时 Electron 起不来；界面核验用 tools/preview-ui.mjs（静态服务 + 无头 Edge + 注入 window.api）。

## 粉笔对标资料
- 行测/申论考点体系：gongkao-app/shared/fenbiTaxonomy.ts（仅结构名称）。
- 实录截图与无障碍树：tools/shots/edge-uia/（*.txt 为页面结构，*.png 为截图）。
- 公开页抓取：tools/pw-capture.mjs（Playwright + 本机 Edge 无头）。

## 约定
- 新增 IPC 通道五步：contract.ts → schemas.ts → handler → preload 白名单 → 页面调用。
- 已做/正确率口径：已做用 ATTEMPTED_SQL（含申论主观作答），正确率只在有客观判分的题上算；错题 = 每题最近一次作答仍错。
- 四关验证：npm run typecheck / npm test / 构建 / npm run lint 必须全绿。
