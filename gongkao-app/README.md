# 公考小究（GongKao Xiaojiu）

本地离线优先的公考 / 行测 / 申论刷题工作台。前端交互参考粉笔电脑端做题界面（去除广告与冗余信息），题库自主可控、数据分析深度可定制。

**本轮新增**：题库/试卷按「单题对象 + 套卷对象 + 多对多卷面题号/章节」拆分；粉笔式专题练习（模块→知识点真实题量/已做量、每模块默认 15 题、跨模块分配、随机种子复现、做题/背题、年份/难度/地区/图片/避重/未做错题筛选、可继续会话、成绩与错题回看）；历年试卷合并地区源卷并明确标记「未导入·源数据可用」，支持章节/卷内题号/每题答案与解析/原卷 PDF/完成次数；交卷后「查看逐题解析」可回看整卷（含未作答题）；数据库优先 + 源 JSON 按唯一题目 id 自动回填/修复（修复日志、界面提示、导入失败清单）；地区题库导入实时显示已处理/新入库/跳过题数与实测速度。此前已有真实离线题库内容包（39 套国考行测真题 2008–2027 / 3,491 道去重题 / 5,386 处内嵌图片，安装后首启幂等导入；行测 768 套 + 申论全量 1,652 套源数据按「历年试卷/题库/行测」「历年试卷/题库/申论」分科目目录保存）、数据库损坏恢复页、GitHub 私有仓库内容包下载、背题模式、练习历史批量删除与类型/时间筛选、错题本排序与自定义日期范围、题库导出（JSON / CSV）与批量选择删除、数据库备份 + 安全恢复、真题卷按卷面模块顺序分节、题库标签筛选、标准考点联想、草稿纸撤销/重做与多色笔、分析页粉笔式三栏报告、首页行测/申论页签与试题搜索。

技术栈：**Electron + React 18 + TypeScript（strict: true, noUncheckedIndexedAccess）+ Zustand + SQLite（better-sqlite3 + Drizzle ORM）+ TailwindCSS + Recharts + TipTap**。所有 IPC 均有类型契约（`src/main/ipc/contract.ts`）并在主进程用 Zod 做运行时校验；渲染进程零 Node API。

## 环境准备（Windows，全部隔离在项目文件夹内）

```powershell
cd gongkao-app
. .\env.ps1         # 设置项目内缓存目录（.cache/）与 NODE_USE_SYSTEM_CA；不改系统环境、不全局安装
npm install         # 依赖装进本项目 node_modules；postinstall 自动准备 better-sqlite3 双 ABI 预编译包
npm run dev         # 开发模式
```

> better-sqlite3 为原生模块：Electron（ABI 130）与 Node（ABI 137）需要不同的二进制。
> `scripts/native-setup.mjs`（已接入 postinstall / dev / test 脚本）自动下载并安放两份预编译包，
> 本机无需 Visual Studio / Python；下载失败时可用 `npm run native:setup` 重试。

## 开发命令

```bash
npm run dev          # 开发模式（先自动校准原生模块，再 electron-vite dev）
npm run typecheck    # 主进程 + 渲染进程双端严格类型检查（必须 0 错误）
npm run lint         # ESLint（no-explicit-any / ban-ts-comment 均为 error）
npm run test         # Vitest 287 用例（含真实 SQLite 集成/性能回归；先自动校准 Node 版原生模块）
npm run build        # 打包渲染产物（out/）
npm run db:generate  # drizzle-kit 生成迁移（schema 变更后）
npm run package      # 见下方「打包说明」
```

## 数据库位置

- 安装版：`%APPDATA%/公考小究/gongkao.db`（Electron `app.getPath('userData')`），升级/卸载不丢数据。
- 开发/测试：可用环境变量 `GONGKAO_DB_PATH=/path/to/dev.db` 覆盖。
- 首次启动自动建表（幂等 DDL，见 `src/main/db/client.ts`）；`src/main/db/migrations/` 内含 drizzle-kit 生成的迁移文件供后续升级。
- 笔记全文搜索：FTS5 trigram 分词（中文子串可检索，≥3 字），更短关键词与旧库自动回退/迁移为 LIKE 语义。

## AI 配置（可选增强）

`设置 → AI 配置`：支持 OpenAI 兼容接口 / DeepSeek / Ollama（本地模型）。API Key 经 Electron `safeStorage` 加密存储（DPAPI），渲染进程永远拿不到明文；调用在主进程发起，30 秒超时、最多重试 1 次，失败优雅降级为规则模式。**未配置 AI 时，题库 / 组卷 / 做题 / 分析 / 笔记全部功能可用。**

- 薄弱诊断报告：分析页数据组装为结构化 prompt → Markdown 报告。
- 错题深度讲解：单题「为什么错 + 正确思路 + 同类题注意点」。
- 申论评估：立意 / 结构 / 论证 / 语言四维度打分与建议。
- AI 优化选题：只允许 LLM 从现有题库中**选择**题目（不生成新题），返回 id 经白名单过滤。

## 题库导入

- JSON（首选）：数组，每条为 `QuestionImportDto`：

```json
[
  {
    "type": "single_choice",
    "stem": "下列说法正确的是（）。",
    "options": { "A": "甲", "B": "乙", "C": "丙", "D": "丁" },
    "correctAnswer": "A",
    "explanation": "……",
    "module": "verbal",
    "subModule": "主旨概括",
    "difficulty": 3,
    "source": "2023 国考 副省级",
    "year": 2023,
    "tags": ["言语理解", "中心理解"]
  }
]
```

- `type`：single_choice / multiple_choice / true_false / fill_blank / subjective / essay
- `module`：verbal / quantitative / judgment / data_analysis / common_knowledge / political_theory（行测），shenlun_summary / shenlun_analysis / shenlun_countermeasure / shenlun_essay / shenlun_practical_writing（申论）
- CSV：首行为表头，常见别名（题型/题干/选项A/答案/解析/模块…）自动映射，向导中可手动改列映射后重解析。
- 查重：题干归一化（去题号前缀、压缩空白、去标点邻近空格、全角转半角）后取 SHA-256 作为唯一指纹；重复题支持「跳过 / 覆盖 / 作为新题保留」。

## 做题界面快捷键

| 按键 | 功能 |
| --- | --- |
| `←` / `→` | 上一题 / 下一题 |
| `A`–`H` 或 `1`–`8` | 选择选项（单选/判断选择即提交，粉笔式） |
| `Enter` | 提交当前题（已提交则跳下一题） |
| `Ctrl+Enter` | 交卷 |
| `?` | 切换不确定标记 |

答题卡：单击开启跳题、双击收起；颜色区分未答（灰）/ 答对（绿）/ 答错（红）/ 不确定（黄点）/ 收藏（星标）。

## 目录速览

```
shared/            主/渲染共享类型与常量（枚举全部 as const，禁止 TS enum）
src/main/          主进程：db（Drizzle schema + client + sql 助手）、ipc（contract/schemas/handlers/register）、services（纯逻辑）
src/preload/       contextBridge 窄接口（invoke/on + 通道白名单）
src/renderer/      React 界面：routes/ components/ stores/ lib/ipc
tests/             Vitest 单元测试（纯函数层）
src/main/db/migrations/  drizzle-kit 生成的迁移
```

## 应用图标

**`build/icon-source.svg` 是唯一的图标源文件**（512×512，蓝色渐变底 + 「公考小究」四字 2×2 网格）。
改图标只改这一个文件，然后重新生成位图：

```powershell
npm run icon:build     # SVG → build/icon.png(512) + icon-{256,128,64,48,32,16}.png
```

图标资源的三个去向（都由 `icon-source.svg` 派生，保持一致）：

| 用途 | 文件 | 说明 |
| --- | --- | --- |
| 安装包 / 快捷方式 / 任务栏 | `build/icon.png` | electron-builder 读取；**Windows 只接受 png/ico，不接受 svg** |
| 界面侧边栏 Logo + 浏览器 favicon | `src/renderer/public/app-icon.svg` | 矢量，任意分辨率清晰 |
| favicon 兜底 | `src/renderer/public/app-icon-128.png` | 不支持 SVG favicon 的环境 |

> `npm run icon:build` 用 Playwright（本机已随 Edge 就绪，不额外装依赖）渲染 SVG；
> 小尺寸用 **CSS transform 缩放整页**再截图 —— 直接改 SVG 宽高会让内部坐标溢出被裁剪。

## 验证矩阵

```powershell
npm run typecheck            # 类型安全（主/渲染进程）
npm run test                 # 287 个测试（含真实 SQLite 集成）
npm run build                # 构建产物
npm run lint                 # 代码规范
npm run verify:preview       # 无头 Edge 截图 + pageerror 门禁
npm run verify:content       # 内容包 manifest / sha256 / 题量 / 题干唯一性
npm run verify:images        # 3,491 题 / 5,386 处内嵌图片：data URI 可解码、无远程图片残留
npm run verify:ui            # 26 项界面行为断言（浏览器 + 注入测试替身；不经过真实主进程）
npm run verify:all-buttons   # 遍历 15 个页面，点击所有可见按钮/勾选框/折叠项与全部 select 选项，零 pageerror
npm run verify:recovery      # 11 项数据库损坏恢复全链路（真实 Electron + 6 万题压力包，测试数据不随包分发）
npm run verify:live          # 真实 Electron 全链路点击（含背题/删除/排序/标签/日期/图片题/图片分类）
npm run verify:package       # 11 项安装包完整性检查
npm run verify:packaged-main # 20 项「打包后的主进程真实运行」检查
npm run verify:all           # 以上 verify 一起跑（需先 build + package）
```

**`verify:live` 是真实点击层**：它自己启动真实 Electron 窗口（项目内独立 userData / SQLite），
通过 CDP + Playwright 用**真实鼠标点击/键盘**走完「导入 → 导航 → 题库详情 → 组卷做题 → 交卷 →
分析 → 错题本 → 笔记 → 设置 → 背题 → 批量删除 → 分类/排序/标签筛选 → 图片题」。
加 `--exe="release\win-unpacked\公考小究.exe"` 可对**打包后的 exe** 跑同一套断言；实际通过数需以当次运行结果为准。

**`verify:packaged-main`** 则用 `ELECTRON_RUN_AS_NODE` + 最小 electron 桩加载 asar 内真实 main bundle，
直接调用 93 个 IPC handler 完成「内容包首导/幂等 → 存题 → 答题 → 判分 → 交卷 → 分析 → 学习目标 →
考点对齐 → 背题 no-op → 删除场次 → 题库导出 → 内容包恢复不覆盖用户题」全链路，
并确认 SQLite 在打包路径下真实创建、内容包就在安装包 `resources/` 内。

> 踩过的坑、环境陷阱、验证方法都整理在 **[PITFALLS.md](PITFALLS.md)**，改代码前建议先扫一眼。

## 打包说明

```powershell
. .\env.ps1        # 项目内隔离环境（npm/Electron/electron-builder 缓存全部落在 .cache/，不改系统环境）
npm run package    # electron-vite build + electron-builder → release/公考小究-x.x.x-x64-setup.exe
```

- `npmRebuild` 会自动把 better-sqlite3 按 Electron ABI 重建（走 prebuild-install 下载预编译包，本机无需 C++ 编译器）。
- 双 ABI 说明：`scripts/native-setup.mjs` 保证 `build/Release/better_sqlite3.node` 为 Electron 版（开发运行/打包用），
  `build/Release/node/better_sqlite3.node` 为 Node 版（Vitest 用，打包时被 files 规则排除）。
- 若 GitHub 证书链报 `unable to verify the first certificate`，env.ps1 已设 `NODE_USE_SYSTEM_CA=1`（Node 改用 Windows 系统证书库）。
- 应用数据（SQLite、AI 密钥）在 `%APPDATA%/公考小究/`，升级/卸载不丢数据；开发态经 `app.setName` 与安装态共用同一目录。
- 应用图标位于 `build/icon.png`（正式发布前建议替换为设计版图标）。

### 本机打包实测注意事项（2026-11-27）

- **打包输出目录固定为 `release`**（`electron-builder.yml` 已配置）。
  **不要再新建 `release-v2/v3/...` 之类的历史目录** —— 曾累计 3.5GB，且每个新目录的 `app.asar`
  都会陆续被 `smartscreen`/Defender 锁住，**删不掉、改名也不行**（详见 `CLEANUP-RELEASES.md`）。
- **asar 被占用导致覆盖失败时**：①`Stop-Process -Name smartscreen,公考小究` 后重试；
  ②仍失败就打包到项目内临时目录，只把 `setup.exe` 复制进 `release`（覆盖安装包不受已解包目录锁定影响）：
  ```powershell
  npx electron-builder --win --config electron-builder.yml -c.directories.output=.cache/package-out
  Copy-Item '.cache\package-out\公考小究-*-x64-setup.exe' 'release\' -Force
  ```
- **PowerShell 下 `-c.directories.output=xxx` 必须整体加引号**。
  不加引号时 PowerShell 会把它解析成 `-c` + `.directories.output=...`，electron-builder 报
  `ENOENT ... '.directories.output=...'`（它把该字符串当成配置文件路径了）。
- **必须显式设缓存目录到项目内**，否则 electron/electron-builder 会去 AppData 下载（该路径被安全策略拒写）：
  ```powershell
  $env:ELECTRON_CACHE="$PWD\.cache\electron"
  $env:ELECTRON_BUILDER_CACHE="$PWD\.cache\electron-builder"
  $env:TEMP="$PWD\.cache\tmp"; $env:TMP=$env:TEMP
  ```

### 一条命令验证安装包（推荐）

```powershell
npm run verify:package        # 验证 release/
npm run verify:packaged-main  # 验证「打包后的主进程真能跑」
npm run verify:live           # 真实 Electron 窗口点击全链路
```

`verify:package` 的 11 项断言：安装包存在且版本号正确 / 体积合理 / 从安装包解出主 exe /
exe 可执行（`--version`）/ asar 存在 / asar 体积 / **main+preload+renderer 三件套齐全** /
**近几轮修复的 15 个关键模块全部进包** / **打包的 renderer 与已验证构建文件名一致** /
**better-sqlite3 已 asarUnpack** / **真实题库内容包已随安装包分发**。

其中第 9 项抓过一个真实事故：改完源码重新 `build` 了但忘了重新 `package`，安装包里还是旧界面。
第 10 项则是最常见的「装完启动即崩」原因（原生模块没解包）。

### 关于「打包后双击运行」的说明（已实测，不再是推测）

本机**可以**启动 Electron 图形窗口，前提是解决两个环境门槛（详见 `PITFALLS.md` C5）：

1. 系统 `%TEMP%` 在受控会话中不可写 → 必须把 `TEMP`/`TMP` 指到项目内（`.cache/tmp`）；
2. Chromium 沙箱初始化被拦截 → 启动时加 `--no-sandbox`（本项目为个人离线应用，安装器快捷方式
   已通过 `build/installer.nsh` 自动附加 `--no-sandbox --disable-gpu --disable-breakpad`）。

**验证证据（2026-11-27）**：
- `verify:live` 对**开发构建**、**打包后的 exe** 与**静默安装后的真实应用**各跑 40 项真实点击，均 **40/40 通过**；
- `verify:packaged-main` 对打包 asar 的主进程跑 **20 项**，全部通过（**93 个 IPC handler**，含 39 套卷 / 3,491 题真实内容包导入/幂等/恢复不覆盖用户题）；
- `verify:package` **11/11**；`verify:recovery` **11/11**（真实损坏库 + 6 万题压力包，进度/取消/隔离/重试）；`verify:images` **ALL PASS（4,987 处图片）**；
- 安装包静默安装到真实目录后，**桌面快捷方式启动成功**（CDP 可连、界面正常加载），卸载亦正常。

**⚠️ 安装包路径限制**：本机 NSIS 安装器从**父目录含中文**的路径启动会直接退出（exit 2，无提示）。
因此 `release/` 里提供了 `install-from-ascii-path.cmd`：把安装包复制到
`C:\Users\<用户名>\gongkao-xiaojiu-setup.exe`（纯英文路径）再启动。详见 `release/安装说明.txt`。

**打包后的应用内置了 CDP 开关**，便于自动化点击验证：

```powershell
$env:GONGKAO_DEBUG_PORT = "9333"      # 必须在启动前设置
$env:GONGKAO_USER_DATA_DIR = "C:\...\.cache\verify-userdata"   # 可选：隔离用户数据
& "release\win-unpacked\公考小究.exe" --no-sandbox --disable-gpu
# 然后用 CDP 连 127.0.0.1:9333 操作界面（node tools/verify-live-app.mjs --exe=... 已封装）
```

（打包后的 exe 会拒绝 `--remote-debugging-port` 这类未知参数，只能走环境变量；
但标准 Chromium 开关 `--no-sandbox` / `--disable-gpu` / `--disable-breakpad` 是接受的。）

## 内置题库内容包与损坏恢复

- 安装包内置内容包（源文件在 `历年试卷/题库/.build/发布包/fenbi-real-papers`，打包后位于 `resources/content-packs/`）：**39 套国考行测真题（2008–2027）/ 3,491 道去重题 / 5,386 处内嵌图片**（题干/选项/正确答案/解析/考点/卷面章节；资料分析、图形推理、图片选项与公式图片全部保留；1,694 道跨卷复用题通过 `paper_questions` 多对多关联）。
- 行测全部 **768 套、89,313 题位**的原始 JSON 与 PDF（768/768 对）按「考试类型/地区/年份」保存在 `历年试卷/题库/行测/`（即 `gongkao-app/历年试卷/题库/行测/`；国考 39、省考 672、市考 26、选调 26、政法干警 5；不含模拟题）；答案 JSON 与答案 PDF 在 `历年试卷/题库答案及解析/行测/`。
- 申论内容包（`历年试卷/题库/.build/发布包/fenbi-shenlun`，打包后同样位于 `resources/content-packs/`）：**1,652 套申论卷 / 5,968 道去重主观题 / 5,757 处内嵌图片（5,731 个远程图片） / 1,652 份试卷 PDF**（国考 41、省考 772、市考 29、选调 63、公安招警 17、申论小模考 730；全部年份 2008–2026）。源 JSON、参考答案与解析按 `历年试卷/题库/申论/` 与 `历年试卷/题库答案及解析/申论/` 保存；每套卷另有本地渲染的 `-答案与解析.pdf`。
- **一键从粉笔增量更新**：双击项目根目录 `一键更新粉笔题库.cmd`，或 `cd gongkao-app && npm run fenbi:update`（只更新行测/申论分别用 `fenbi:update:xingce` / `fenbi:update:shenlun`；环境诊断用 `fenbi:diagnose`）。自动枚举公开目录、比对本地缺失、复用用户已打开的 Edge 登录态抓取、落盘 JSON、更新目录/答案/PDF、重建内容包并校验；全流程日志与错误码见 `../docs/FENBI_UPDATE.md`。不会新开/关闭/重启 Edge，也不复制 Cookie。
- 来源与解析规则见 `历年试卷/题库/README.md`（项目唯一题库源数据）；内容包校验：`npm run verify:content`（manifest / sha256 / 题量 / 每道题必填字段 / 题干唯一），图片校验：`npm run verify:images`。
- 首次启动自动校验并幂等导入（`skip`，不覆盖用户已有题目/答案/笔记/目标）；内容包版本变化才会重新校验补齐。**导入在后台进行**：界面立即可用，右上角显示小进度卡；完成时系统响铃并自动刷新当前页，不再整页挡住应用。
- 数据库损坏时进入恢复页：内置内容包 → 本地备份 / GitHub 私有仓库；**旧库只改名隔离**（`gongkao.db.corrupt-<时间戳>`），进度显示阶段/百分比/中文说明，可取消；内容包只恢复题库，作答/笔记/目标需从本地备份恢复。
- 设置页可配置 GitHub 私有仓库（owner/repo、分支、目录、fine-grained token）。令牌经 Electron safeStorage 加密，只写不读；**应用只下载内容包，不向任何服务器上传本地数据库/作答/笔记/令牌**。
- 测试用内容包位于 `tests/fixtures/starter`（18 道真实国考真题，`seedOnly`），只被自动化测试使用，**不在开发态扫描目录，也不随安装包分发**。

## 地区题库（可选地区包）

桌面端「题库 → 地区题库」页（首页「专项练习」卡片内的「题库管理」进入）会读取项目内 `历年试卷/题库/行测/catalog.json` 与各卷源 JSON/PDF：
`已入库可直接练` 的试卷才计入题库与专题统计；其余 729 套显示为「源数据已具备·未导入」，
选择后导入（含图片下载与卷面题号）才会出现在「历年试卷」并参与练习。

