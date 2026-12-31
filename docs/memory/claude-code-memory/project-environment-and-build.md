---
name: project-environment-and-build
description: 公考小究的本机构建/打包/验证环境事实与踩坑（路径、四关命令、electron-builder 用法、TEMP 指向项目内、verify 脚本、Electron 启动条件）
metadata:
  type: project
  originSessionId: 7def2ebf-29fa-4350-8cc0-35306d57397f
  modified: 2026-12-30T11:54:01Z
---

# 本机环境与构建 / 打包 / 验证

## 路径
- 项目根：`C:\Users\lmh12\Desktop\公考小究`（含中文；git 浅克隆 `--depth 1`，`origin = https://github.com/1qaz0okm2wsx/gongkao-xiaojiu.git`，已从 gh-proxy 镜像地址改回官方地址）。
- 应用：`gongkao-app/`（Electron 33 + React 18 + TypeScript strict + better-sqlite3 + Drizzle + Zustand + Tailwind + Radix + Recharts + TipTap（渲染层未用）+ vitest 2 + electron-builder 25 + electron-vite）。
- 缓存：`gongkao-app/.cache/`（npm/Electron/构建缓存都在项目内，TEMP/TMP 也要指向项目内）。构建输出 `gongkao-app/out/`、`release/`。
- Claude Code 会话：`C:\Users\lmh12\.claude\projects\C--Users-lmh12-Desktop-----\`；记忆：其下 `memory\`（本会话起有内容）。

## 构建四关（收工必跑，全绿才算完）
1. `npm run typecheck`
2. `npm test`
3. `npm run lint`
4. 构建（`npm run build`；build ≠ package，出包后还要 `verify:package` + `verify:packaged-main`）
- 界面改动加 `verify:ui`。静态四关不是充分条件：`verify:*` 有硬编码断言/假阳性历史（V-1~V-6），断言应从 manifest 动态读取。

## 踩坑（已实测）
- **TEMP/TMP 必须指向项目内**：系统 Temp 被拒写，esbuild 报 Access is denied。
- 构建前先清 `out/`（否则触发 safe-delete 批量删除保护）。
- 测试里不要用 `cpSync(recursive)`（本机 Vitest worker 会直接退出）；用逐文件 `copyFileSync` 的 `copyDirSync`。`.vite/` 已进 `.gitignore`。
- 启动 Electron 前清 `ELECTRON_RUN_AS_NODE`；设置 `ELECTRON_CACHE=.cache/electron`、`ELECTRON_BUILDER_CACHE`。
- 启动 Electron 若 `ELECTRON_RUN_AS_NODE` 被继承会当 Node 跑；无交互桌面（headless/服务会话）时 Electron 起不来 —— 界面核验用 `tools/preview-ui.mjs`（静态服务 + 无头 Edge + 注入 `window.api`）、`tools/pw-capture.mjs`（Playwright + 本机 Edge 无头）、`tools/uia-act.ps1`（UIA）。
- 打包：`npx electron-builder --win --config electron-builder.yml -c.directories.output=<全新目录名>`（带 `ELECTRON_CACHE=.cache/electron`），再把安装包复制到 `release/`；已生成的 `win-unpacked\resources\app.asar` 会被外部进程占用，旧输出目录不可复用。**输出固定 `release`（不建 release-v2/v3）**；安装包要从**纯英文父目录**启动（中文路径有问题）。
- Electron 沙箱不需要（`sandbox:false`），安全边界靠 contextIsolation + preload 窄接口 + IPC 主进程代理。
- 不要用 PowerShell 管道改中文源码（会破坏编码）。
- 推送到 GitHub 不稳定时历史做法：固定 GitHub IP + 重试（见 `.cache/push-073.log`）。
- 用户已登录的 Edge：绝不关闭/重启/新开；探索粉笔页面用无头 Edge 或 UIA 只读（曾在已登录账号下误点开 3 场未交卷练习，已告知用户）。

## 打包与打包应用真实测试（2026-12-31 实测，用户要求，见 [[feedback-real-testing-packaged-app]]）
- **真实测试必须打包**：`cd gongkao-app && npm run package` → `release/win-unpacked` + `release/公考小究-<version>-x64-setup.exe`；随后在项目文件夹运行 `npm run verify:package`（13/13，含解包 exe 无头真实启动）、`npm run verify:packaged-main`（22/22，安装包内 app.asar）、`npm run verify:live:packaged`（真实打包 `release/win-unpacked/公考小究.exe`，42/44 passed、2 skipped、0 failed）。不能只跑单个 vitest 文件冒充真实测试。
- 打包前需要内容包 `历年试卷/题库/.build/发布包/{fenbi-real-papers,fenbi-shenlun}`：运行 `node tools/fenbi-papers-import.mjs`、`node tools/fenbi-shenlun-import.mjs`（需要 `.cache/shenlun-queue.json`）再用 `scripts/build-content-pack.mjs`（可加 `--created-at` 可复现）重建；缺内容包时 electron-builder extraResources 会失败。
- electron-builder 25.1.8 下载 NSIS/winCodeSign 走 `ELECTRON_BUILDER_BINARIES_MIRROR=https://gh-proxy.com/https://github.com/electron-userland/electron-builder-binaries/releases/download/`；winCodeSign 解压会遇到 darwin 符号链接权限错误，把已有解压目录放到 `.cache/electron-builder/winCodeSign/winCodeSign-2.6.0` 可跳过。
- 新版 NSIS 安装包 7za 解包后直接是 `resources/app.asar`（没有 `$PLUGINSDIR/app-64.7z`）；verify 脚本需兼容两种布局，7z 可执行文件缺 `tools/7zip` 时回退 `node_modules/7zip-bin/win/x64/7za.exe`。
- `verify-live-app.mjs` 只认 `--exe=路径`（不是 `--exe 路径`）；看日志 `启动 打包应用` 才是真的打包测试。2026-12-31 用户要求后默认**可见窗口**（日志 `window=visible`），只有显式 `--headless` 才隐藏（CI/无人值守）。
- 最终安装包（**v0.7.4**，2026-12-31 20:50 重建）：`release/公考小究-0.7.4-x64-setup.exe` **590,920,664 字节**（SHA-256 `5558c8a5c75e1ca7a6fec63481cd4305952c84d808f0c33ac149dae2a5772dcd`；Release 资产名 `gongkao-xiaojiu-0.7.4-x64-setup.exe`）；win-unpacked/resources/content-packs 含 100M 行测 + 684M 申论；题库 Release 资产 `gongkao-xiaojiu-question-bank-v0.7.4.7z`（257,333,197 字节，SHA-256 `5f83d4ab…e0345ec7`）。
- **可见窗口 + 真实点击手测**（见 [[feedback-visible-real-person-testing]]）：`.cache/manual-student/ui-driver.ps1`（不提交）提供 `info/shot/click/dblclick/drag/wheel/key/type/paste/activate/move`；`PrintWindow` 后台截图（每步用 Read 检查），真实鼠标/键盘前用 `AttachThreadInput` 把本应用临时切前台并断言，避免误触用户 Edge。启动用 `.cache/manual-student/launch-student2.ps1 -Tag <tag>`（全 ASCII，`ProcessStartInfo UseShellExecute=false` 经 `cmd /c` 启动，绕开新 exe 的「打开文件 - 安全警告」），隔离数据在 `.cache/gui-verify/<tag>*`。点击带 `title` 的控件后要 `move` 光标移开再截图，避免 Electron tooltip 小窗顶替 `MainWindowHandle`（出现 344×50 小图）。

## 压缩/自检脚本
- `docs/memory` 同步见 [[feedback-memory-sync-two-places]]。
- 审计辅助脚本放在 `C:\Users\lmh12\AppData\Local\Temp\audit-verify\`（`gh.mjs`、`extract_user_msgs.cjs`、`extract_summaries.cjs`、`build_doc.cjs`、`msgs-*.json`、`summ-*/`、`gp-mem-history/`）—— 临时目录，可能被清理，重建方法在 [[feedback-github-credentials-and-pull]] 与 [[reference-memory-sources]]。

**Why:** 这些都是本项目在本机真实踩过的坑，重做时会再遇到。
**How to apply:** 构建/打包/验证前对照本清单；任何命令输出异常先查 TEMP/TMP 与 `.cache`。
