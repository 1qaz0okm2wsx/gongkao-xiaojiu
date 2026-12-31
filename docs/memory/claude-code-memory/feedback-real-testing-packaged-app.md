---
name: feedback-real-testing-packaged-app
description: 用户 2026-12-31 的测试硬要求——真实测试必须打包并在项目文件夹里运行打包后的应用来验证，不能只跑单个测试文件
metadata:
  type: feedback
  originSessionId: 7def2ebf-29fa-4350-8cc0-35306d57397f
  modified: 2026-12-31T14:40:00+08:00
---

# 真实测试 = 打包 + 在项目文件夹中运行应用测试（用户 2026-12-31 原话）

> 原话：「**真实测试都需要打包、并在项目文件夹中运行应用测试，而不是单个的运行测试文件。这是测试的要求，同样要写入项目的记忆文件中**」

## 要求

1. **真实测试必须打包**：改完源码后不能只跑 `vitest` 单个测试文件 / 单个测试套件就宣称「真实测试完成」；必须 `cd gongkao-app && npm run package` 产出安装包 / `release/win-unpacked`（输出固定在 `gongkao-app/release/`）。
2. **在项目文件夹中运行应用测试**：从项目文件夹（`C:\Users\lmh12\Desktop\公考小究`）用打包后的应用跑真实端到端测试，例如：
   - `cd gongkao-app && npm run verify:package`（解包安装包 + 解包 exe 无头真实启动）
   - `cd gongkao-app && npm run verify:packaged-main`（对打包后的 `resources/app.asar` 主进程 / IPC 验证）
   - `cd gongkao-app && npm run verify:live:packaged`（`tools/verify-live-app.mjs --exe=release/win-unpacked/公考小究.exe`，真实打包应用窗口点击 / 真实 IPC 全流程）
   - 真实 Electron 套件 `npm run verify:ui`（`tools/verify-live-app.mjs`，对 dev `out/`）；出包后对打包产物用 `verify:live:packaged`。
3. **不能只跑单个测试文件**：`typecheck` / `npm test` / `lint` / `build` 仍是改代码后的四关基础，但「真实测试」的验收标准还包括打包 + 在项目文件夹里运行打包应用测试；汇报结果时要写明跑了哪些打包应用测试和真实数字（通过/跳过/失败），不得用单个 vitest 文件冒充完整真实测试。
4. **环境约束不变**：打包前后 `TEMP/TMP`、`ELECTRON_CACHE`、`ELECTRON_BUILDER_CACHE` 指向项目内 `.cache`；安装包从纯英文父目录启动（`release/install-from-ascii-path.cmd`）；不下载安装包 `.exe`；不触碰用户 Edge；不弹 GitHub 登录；打包输出固定 `release`。

## 为什么

- 单元测试/静态测试/假 IPC 的 `verify:mock-ui` 曾让「25/25、44/44、ALL PASS」虚高（`待完善.md` V-1~V-8 审计）；用户明确真实测试要覆盖打包后的真实应用，在项目文件夹里运行应用来验证，而不是只跑孤立测试文件。
- `verify-live-app.mjs` 支持 `--exe=<路径>`（必须带等号，空格写法会被 readArg 忽略而回退 dev Electron）；`verify:live:packaged` 已接入 `--exe=release/win-unpacked/公考小究.exe`；`verify:package` 会解包 NSIS 并真实启动解包后的 exe；`verify:packaged-main.mjs` 针对 `resources/app.asar` 主进程。

## 怎么执行（每次交付前）

1. `cd gongkao-app`（环境变量 `TEMP/TMP` 指向 `.cache/tmp`，`ELECTRON_CACHE`/`ELECTRON_BUILDER_CACHE` 指向 `.cache`）
2. `rm -rf out && npm run build`
3. `npm run package`（产出 `release/win-unpacked` + `release/公考小究-<version>-x64-setup.exe`）
4. 运行：`npm run verify:package` → `npm run verify:packaged-main` → `npm run verify:live:packaged`（以及按需 `npm run verify:ui` / `npm run verify:recovery` / `npm run verify:source` / `npm run verify:content` / `npm run verify:images`）
5. 如果本机缺少内容包 `.build/发布包` 或 `release/` 导致某项不能跑，必须说明缺失产物和原因，不能伪造结果；打包后必须重新跑真实打包应用测试。
6. 把结果写进 `PROGRESS.md` / `待完善.md`，并在汇报表格中列出实际通过/跳过/失败数。

**Why:** 用户 2026-12-31 明确批评只跑单个测试文件不算真实测试；要求打包后在项目文件夹里运行应用测试。
**How to apply:** 每次完成开发后按上面 6 步执行；不要用单个 vitest 用例或假 IPC 脚本代表真实测试。参见 [[feedback-working-style]]、[[project-environment-and-build]]、[[project-status-and-backlog]]。
**2026-12-31 追加：** 真实测试还必须显示可见的应用界面、模拟真人真实点击按钮做题（不能通过测试文件/代码点击代替）、每一步后台截屏并检查是否正常、不需要每步把应用置顶；详见 [[feedback-visible-real-person-testing]]。
