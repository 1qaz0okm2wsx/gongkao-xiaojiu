# 公考小究（GongKao Xiaojiu）

本地离线优先的公务员考试刷题桌面应用。前端交互参考粉笔电脑端做题界面（去除广告与冗余信息），题库自主可控、数据分析深度可定制。

技术栈：**Electron + React 18 + TypeScript（strict: true, noUncheckedIndexedAccess）+ Zustand + SQLite（better-sqlite3 + Drizzle ORM）+ TailwindCSS + Recharts + TipTap**。所有 IPC 均有类型契约并在主进程用 Zod 做运行时校验；渲染进程零 Node API。

当前版本：**v0.7.4**。

> GitHub Release：`https://github.com/1qaz0okm2wsx/gongkao-xiaojiu/releases/tag/v0.7.4`
> 安装包资产：`gongkao-xiaojiu-0.7.4-x64-setup.exe`（590,920,664 字节，2026-12-31 按当前源码重建）
> SHA-256：`5558c8a5c75e1ca7a6fec63481cd4305952c84d808f0c33ac149dae2a5772dcd`
> 题库资产：`gongkao-xiaojiu-question-bank-v0.7.4.7z`（257,333,197 字节，SHA-256 `5f83d4ab4dba2ae6305848313e1f426adae8ccdb278fe90bb49e4812e0345ec7`）；源码包不含题库，使用 `拉取题库.cmd` 拉取。
> 本项目长期记忆与要求全集随仓库上传在 [`docs/memory/`](docs/memory/)（含 `USER-REQUIREMENTS.md`、`MEMORY.md`、`claude-code-memory/`、`claude-code/`、`github-workbuddy/`），入口见 [`CLAUDE.md`](CLAUDE.md)。

> **启动桌面应用**：双击根目录 **`启动公考小究.cmd`**（或 `gongkao-app\release\启动公考小究.cmd`）。
> 也可直接双击 `release\win-unpacked\公考小究.exe`：应用会从 exe 所在目录逐级向上查找 `历年试卷/题库`，能读到全部 7,474 套行测源卷。
> 若双击 exe 在 Chromium 沙箱初始化阶段直接退出，请改用启动器（已附加 `--no-sandbox`）。**本项目不需要也不启用 Chromium 沙箱**，该提示只是规避 Windows 直接双击时默认沙箱先于应用代码初始化的环境问题。
> 安装版只随包分发两个内容包（39 套行测 + 1,652 套申论），不包含项目内的 7,474 套行测源 JSON。
> 若双击 `release\win-unpacked\公考小究.exe` 报「找不到 ffmpeg.dll」，说明该目录是打包中断留下的半成品，
> 缺少 Electron 运行时；请用安装包安装，或重新解出完整 `win-unpacked`（`verify:package` 第 12 项会检查）。

> 2026-12-02 的完整变更、数据口径与「不同文件说法不一致」清单见 **[gongkao-app/docs/2026-12-02-变更与文档冲突.md](gongkao-app/docs/2026-12-02-变更与文档冲突.md)**。冲突项没有替用户做决定，已逐条列出等待确认。
>
> **问题追踪**：所有未解决问题统一登记在 **[问题追踪.md](问题追踪.md)**；完美解决后移入 **[已完成问题.md](已完成问题.md)**。当前无未解决代码/测试问题：`verify:ci` 四关（typecheck 0 / lint 0 / `npm test` 679 passed / 95 passed files（3 skipped files，5 skipped tests；共 98 文件 684 用例）/ build）；v0.7.4 安装包验证 `verify:package` 13/13、`verify:packaged-main` 22/22、`verify:live:packaged` 42/44 passed（2 skipped，0 failed，`window=visible`）、`verify:ui` 42/44 passed（2 skipped，0 failed）；`verify:source`/`verify:content`/`verify:images` ALL PASS、`verify:mock-ui` 25/25、`verify:all-buttons` MOCK ALL PASS（15 页 / 1049 点击）、`verify:recovery` 12/12、`verify:highlight`/`verify:splitter` PASS；可见界面真实点击手测（打包 exe 可见窗口 + 真实鼠标/键盘 + 每步 PrintWindow 截图检查）发现并修复 3 个 bug（答题卡展开 / Enter 下一题 / 复盘解析布局），修复后已重新打包并复测；仅余 Q-6 环境说明与 Q-9 客观数据/外部限制。

## 2026-12-02 当前产品口径

- **两套题库彻底分开**：快速练习、智能组卷、历年试卷只用「历年试卷」源 JSON；专项练习只用「专项题库」（当前 0 题，等待后续导入）。
- **首页专项练习**：行测固定 6 个模块、申论固定 5 个模块；申论页只保留「历年试卷 + 智能组卷」两张入口卡（不再显示「申论专项」卡），下方专项练习树照常显示；模块 → 多级考点直接展开，每一级都可点「去练习」，0 题也显示「暂无专项题目」而不是置灰。展开/收起状态会记住上次。
- **启动不遮挡（2026-12-02）**：打开应用先显示首页；数据库健康检查和个人数据缓存重建在后台完成，右上角小进度卡提示，导航和按钮仍可点击。只有数据库真的损坏才进入恢复页。
- **数据库是纯缓存**：干净退出且个人数据 JSON 通过 manifest/sha256/计数校验后，SQLite 缓存可删除；下次启动从桌面 `gongkao-xiaojiu/user-data` 重建。答题/笔记/草稿按防抖持续写 JSON，关闭时只补最后一个防抖窗口，不再长时间等待。
- **考试规则**：历年试卷、智能组卷都是 120 分钟倒计时考试，时间到自动交卷并生成报告；智能组卷与真题卷一样交卷后统一判分。快速练习仍即时判分。
- **智能组卷抽题**：题量强制精确；模块分布写入数据库；近 10 年优先；尽量避开做过的题（不足时放宽并提示）；行测言语按选词填空/片段阅读/语句表达、判断按图形/定义/逻辑/类比抽题。
- **统一做题**：移除独立「背题模式」；历史 `study_mode` 场次已由 schema v14 迁移为普通做题记录，不再区分背题。
- **错题训练**：错题本点「错题训练」，答对后弹窗选择「移出错题本 / 保留」；逐题覆盖写入个人数据 JSON。
- **历史与草稿**：首页顶部显示最近 5 场练习 + 「全部」，完整历史可查看每场做了哪些题；草稿纸改为全屏轻微变暗覆盖层，可直接在页面上画并持久化。
- **申论分值**：5 题结构固定为第 1 题 10 分、第 5 题 35 分，中间三题按字数落入 10-15 / 15-20 / 20-25 分，合计 100；主观题不自动判分。
- **源目录只读**：`历年试卷/`（含未来专项训练）运行期禁止写入；图片缓存改到 `%APPDATA%/公考小究/source-assets`，缺题只按本地源 JSON 结构补回。
- **加载顺序（2026-12-02 优化）**：打开应用不导入题库；历年试卷列表只读 catalog 目录；点开某套卷（查看详情/开始练习）时才读取该卷 JSON；智能组卷 / 快速练习按需抽样，只把选中的题导入运行期缓存。抽题池从 88.7 万个题位对象改为约 4.1 万个章节区间，额外内存约 5MB。
- **智能组卷**：默认从行测全部 **7,474 套源 JSON**（含模拟卷）按「政治理论 20 / 常识 15 / 言语 30 / 数量 10 / 判断 35 / 资料 20」随机抽 130 题，不要求先导入。
- **成绩计算按每套卷的实际结构（统一 100 分制）**：行测按章节 `presetScore ÷ 章节实际题量` 分摊（不同卷每题分值不同，如 0.8 / 1.0 / 0.5 分），申论按题干声明分值（10 分 / 15 分）折算为 100 分制，无固定卷面的练习按模块权重折算为 100 分制；结果同时显示百分制成绩与卷面得分。
- **快速练习**：自选题量与**一个**模块，固定从历年试卷抽题，不与专项题库混用。
- **练习历史**：只显示真正开始作答的场次，空白卷不显示。
- **错题 / 收藏 / 笔记**：统一按题卡片展示；解析下方直接写笔记，3 秒、失焦或离开页面自动保存；同一道题只保留一条笔记；清爽无广告。
- **界面去重**：「地区题库」「题目管理」不再出现在导航；首页重复的练习历史 / 预测分 / 错题 / 笔记 / 收藏栏已删除；题库从文件夹自动加载，界面不出现「导入」步骤。
- **个人数据 JSON（方案 A）**：安装器创建、应用启动时补建 Windows 桌面 `gongkao-xiaojiu`；`user-data/` 是个人数据真源，SQLite 是可删除、可从 JSON 重建的缓存；关闭应用前先让渲染层保存防抖内容，导出到 staging 目录并校验 manifest/sha256/计数，再目录级切换并保留上一版快照。详见下方「数据存放位置（方案 A）」。

## 从 GitHub 拉取题库（源码包默认不含题库）

源码压缩包 / 仓库只包含源码与说明文档，**题库 JSON 作为 GitHub Release 资产单独分发**（仓库已公开）。
首次使用或换机时：

```bash
cd gongkao-app
npm install          # 安装依赖（含 7zip-bin，用于解压题库）
node ../tools/fetch-question-bank.mjs
```

也可以直接双击项目根目录的 **`拉取题库.cmd`**。

脚本会：

1. 从 GitHub Release 下载 `gongkao-xiaojiu-question-bank-v0.7.4.7z`；
2. 校验文件大小与 SHA-256（不匹配立即终止）；
3. 解压到 `gongkao-app/历年试卷/题库`（行测 + 申论）；
4. 自动建立 `历年试卷/题库答案及解析` 硬链接镜像；
5. 已有题库默认拒绝覆盖，`--force` 会先备份旧目录再替换。

`--help` 可查看 `--dest`、`--archive`、`--dry-run` 等参数。

## 一键更新粉笔题库

双击项目根目录的 **`一键更新粉笔题库.cmd`**，或在 `gongkao-app/` 下运行：

```bat
npm run fenbi:update          :: 行测 + 申论
npm run fenbi:update:shenlun  :: 只更新申论
npm run fenbi:update:xingce   :: 只更新行测
npm run fenbi:diagnose        :: 环境/登录/接口/目录诊断
```

更新器会复用用户已打开的 Edge 登录态（UIA 选中粉笔/空白标签页并在地址栏注入抓取脚本），不新开/关闭/重启 Edge，不复制 Cookie；抓取只回传 `127.0.0.1`。完整原理、日志位置、错误码与排查见 **[docs/FENBI_UPDATE.md](docs/FENBI_UPDATE.md)**。

## 仓库结构

```
.
├─ gongkao-app/          # Electron 应用主目录（源码、测试、构建配置）
│  ├─ src/
│  │  ├─ main/           # 主进程：数据库、IPC、服务
│  │  ├─ preload/        # 预加载脚本（白名单桥接）
│  │  └─ renderer/       # React 渲染进程
│  ├─ shared/            # 三端共享类型与常量
│  ├─ tests/             # Vitest 用例（含真实 SQLite 集成测试）
│  ├─ scripts/           # 原生模块校准、内容包构建等辅助脚本
│  ├─ 历年试卷/           # 唯一题库源数据根目录
│  │  ├─ 题库/           # 行测 7,474 套源 JSON + 申论 1,652 套（真实卷 + 模拟卷）；当前不含 PDF
│  │  └─ 题库答案及解析/  # 同结构答案 JSON 镜像；当前不含 PDF
│  └─ tests/fixtures/     # 仅测试用真实 18 题内容包（不随安装包分发）
├─ tools/                # 开发期辅助工具
│  ├─ *.mjs / *.ps1      # CDP 截图、UIA 自动化、UI 预览等脚本
│  ├─ shots/             # UI 还原度核验截图与无障碍树
│  └─ fenbi-ref/         # 粉笔客户端结构只读参考（第三方，已忽略入库）
├─ 公考应用.txt           # 开发任务书（提示词 0–14 + 工程铁律 + 验收标准）
├─ 项目现状总览.md        # 一页看懂：已构建功能 / 数据规模 / 踩坑与解决 / 待办
├─ PROGRESS.md           # 开发进度交接枢纽
└─ IMPROVEMENTS.md       # 持续完善任务队列
```

> `tools/fenbi-ref/`、`tools/7zip/`、安装包与构建产物均为第三方/可再生产物，未纳入版本库，见 `.gitignore`。

## 快速开始

```powershell
cd gongkao-app
. .\env.ps1         # 项目内隔离环境：缓存落在 .cache/，不写系统环境
npm install         # 依赖装进本项目的 node_modules；postinstall 自动准备 better-sqlite3 双 ABI 预编译包
npm run dev         # 开发模式
```

> `better-sqlite3` 为原生模块：Electron（ABI 130）与 Node（ABI 137）需要不同二进制。
> `scripts/native-setup.mjs`（已接入 postinstall / dev / test）自动下载并安放两份预编译包，
> 本机无需 Visual Studio / Python；下载失败时可用 `npm run native:setup` 重试。

## 开发命令

```bash
npm run dev          # 开发模式（先自动校准原生模块，再 electron-vite dev）
npm run typecheck    # 主进程 + 渲染进程双端严格类型检查（必须 0 错误）
npm run lint         # ESLint（no-explicit-any / ban-ts-comment 均为 error）
npm run test         # Vitest 用例（含真实 SQLite 集成/性能回归）
npm run build        # 打包渲染产物（out/）
npm run cache:clean  # 查看 .cache 中可清理的打包/测试产物（cache:clean:apply 执行清理）
npm run package      # 构建 + electron-builder 打 Windows NSIS 安装包
```

## 数据存放位置（方案 A）

> **`user-data/` 是个人数据真源；SQLite 是可删除、可从 JSON 重建的运行期缓存。**
> 旧文档写的「SQLite 主库 + JSON 镜像」已废弃。

- **个人数据真源**：Windows 桌面 `gongkao-xiaojiu/user-data/`（安装器创建、启动补建）：
  - `manifest.json`：版本、计数、每个文件的 sha256/大小；最后写入。
  - `sessions/<sessionId>/session.json` + `questions-*.json` + `answers-*.json`：场次元数据、题目快照与逐题作答（单文件约 1.5MB 上限）。
  - `notes/question.json`、`notes/other.json`：题目笔记与非题目目标笔记。
  - `flags.json` 或 `flags/part-*.json`：收藏 / 存疑（包含显式取消后的状态）；超过 2MB/2000 条自动分片。
  - `settings.json`、`goals.json`、`drills.json`、`essay-drafts.json`、`stats-snapshots.json`、`ai-analyses.json`、`import-batches.json`。
  - `questions/manual.json`、`questions/edits.json`、`tags.json`：手工题、用户对源题的编辑与标签关联；源题库仍以 `历年试卷/题库/` JSON 为准。
- **可读派生视图**（不参与导入）：`行测/`、`申论/`、`错题/`、`收藏/`、`笔记/`、`练习历史/`。它们由 `user-data` 与源题库生成，方便直接打开查看。
- **SQLite 缓存**：`%APPDATA%/公考小究/gongkao.db`。答题先写 SQLite（`answer_records` 按题增量），变更按 1.5 秒防抖只重写本场/本集合的 `user-data` JSON，不再每题重写全部历史。
- **关闭应用**：先最小化，冲掉最后一个防抖窗口并校验 manifest/sha256；没有新改动时跳过全量重写，通过后弹出「个人数据已保存，可以安全退出」，用户确认才退出。保存失败会恢复窗口并提示；不会静默丢数据。
- **缓存清理**：干净退出且 JSON 校验通过后删除 db/wal/shm；下次启动从 `user-data` 重建。异常退出或选择「不保存直接退出」时保留数据库。
- **重建**：删除 `gongkao.db` 后启动，会从 `user-data` 重建会话、作答、笔记、收藏、目标、草稿、错题逐题覆盖等；源题库直接从 `历年试卷/题库/` JSON 重新加载。
- 开发/测试：`GONGKAO_DB_PATH=/path/to/dev.db` 覆盖缓存路径；`GONGKAO_PERSONAL_DATA_DIR` 覆盖桌面用户数据目录。
- SQLite schema v14（v10 延期判分 + v11 最近活动时间 + v12 暂停持久化 + v13 错题逐题保留/移出 + v14 移除背题模式）：`practice_sessions.grading_mode`（真题卷 `deferred` 交卷后统一判分）、`answer_records.graded_at`（判分定稿标记）、`practice_sessions.last_active_at`（恢复未完成会话时排除离线墙钟时间）、`practice_sessions.paused_total_ms` / `paused_at`（暂停状态持久化）、`data_meta`。
- 笔记全文搜索：FTS5 trigram；`notes_question_target_uq` 唯一索引保证一道题一条笔记。

## 内置题库与损坏恢复

- 行测源数据（唯一真源，直接读 JSON）：`gongkao-app/历年试卷/题库/行测/catalog.json` 当前登记 **7,474 套 / 887,538 个卷面题位**。其中 **768 套真实卷 / 89,313 题位**（国考 39、省考 657、市考 26、选调 38、政法干警 8），**6,706 套模拟卷 / 798,225 题位**（国考模拟 501、省考模拟 6,205）。智能组卷与快速练习按用户要求从全部 7,474 套中随机抽题；界面统计如需区分真实卷，看 catalog 的 `category` 字段。
- 申论源数据：**1,652 套 / 5,962 卷面题位**（已剔除 25 道「认真阅读给定资料，简要回答下面两题」导语母题——它们不是可作答题目），答案与解析镜像在 `历年试卷/题库答案及解析/申论/`。
- 安装包内置内容包（源文件在 `gongkao-app/历年试卷/题库/.build/发布包/fenbi-real-papers`，打包后位于 `resources/content-packs/`）：**39 套国考行测真题（2008–2027）/ 3,491 道去重题 / 5,386 处内嵌图片**；申论内容包 **1,652 套 / 5,943 道去重主观题**（0 题缺参考答案；495 道源数据确实没有解析，界面显式提示「源数据缺失」，不伪造）。内容包用于离线恢复；日常历年试卷与智能组卷直接读源 JSON，不要求预先导入。
- **题库从文件夹自动加载**：历年试卷 / 快速练习 / 智能组卷直接读源 JSON，不要求预先导入。内容包仅在数据库损坏恢复时作为数据来源，导入在后台幂等进行，不覆盖用户已有题目、作答、笔记或学习目标；应用界面不再提供内容包 / 仓库导入面板。
- 数据库损坏时进入恢复页，可从内置内容包、本地备份或已保存的 GitHub 私有仓库恢复；旧库只改名隔离不删除，恢复过程有进度与取消。
- 内容包只恢复题库；作答/笔记/目标需用桌面 `gongkao-xiaojiu` JSON 或本地备份恢复。GitHub 令牌加密存储，应用只下载内容包，不上传用户数据。
- 来源与重建方式以 `gongkao-app/历年试卷/题库/行测/catalog.json`、`申论/catalog.json` 为准；四份配套说明：`历年试卷/题库/README.md`、`内容包说明.md`、`共享试卷说明.md`、`完整性核对.md`，结构说明见 `gongkao-app/docs/QUESTION_PAPER_STRUCTURE_PLAN.md`；本地校验 `npm run verify:source`，内容包/图片校验 `verify:content` / `verify:images`；`starter` 包仅用于测试，不随安装包分发。

## AI 配置（可选增强）

`设置 → AI 配置`：支持 OpenAI 兼容接口 / DeepSeek / Ollama（本地模型）。API Key 经 Electron `safeStorage` 加密存储（DPAPI），渲染进程永远拿不到明文；调用在主进程发起，30 秒超时、最多重试 1 次，失败优雅降级为规则模式。
**未配置 AI 时，题库 / 组卷 / 做题 / 分析 / 笔记全部功能可用。**

- 薄弱诊断报告：分析页数据组装为结构化 prompt → Markdown 报告。
- 错题深度讲解：单题「为什么错 + 正确思路 + 同类题注意点」。
- 申论评估：立意 / 结构 / 论证 / 语言四维度打分与建议。
- AI 优化选题：只允许 LLM 从现有题库中**选择**题目（不生成新题），返回 id 经白名单过滤。

## 题库数据格式（内容包 / 恢复用）

> 应用界面**不提供手工导入入口**：历年试卷、快速练习、智能组卷都直接从文件夹源 JSON 自动加载。  
> 下面的结构用于内置内容包与数据库恢复。

- JSON（首选）：数组，每条为 `QuestionImportDto`：

```json
[
  {
    "type": "single_choice",
    "stem": "下列说法正确的是（　）。",
    "options": { "A": "甲", "B": "乙", "C": "丙", "D": "丁" },
    "correctAnswer": "A",
    "explanation": "……",
    "module": "verbal",
    "subModule": "主旨概括",
    "difficulty": 3,
    "source": "2023 国考（副省级）",
    "year": 2023
  }
]
```

- 格式示例（真实国考真题，仅自动化测试使用）：`gongkao-app/tests/fixtures/starter/shard-0001.json`。
- 支持格式错误的行级报告与去重指纹（题干 + 选项 + 答案归一化后哈希）。

## 许可

MIT
