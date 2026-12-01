# 公考小究（GongKao Xiaojiu）

本地离线优先的公务员考试刷题桌面应用。前端交互参考粉笔电脑端做题界面（去除广告与冗余信息），题库自主可控、数据分析深度可定制。

技术栈：**Electron + React 18 + TypeScript（strict: true, noUncheckedIndexedAccess）+ Zustand + SQLite（better-sqlite3 + Drizzle ORM）+ TailwindCSS + Recharts + TipTap**。所有 IPC 均有类型契约并在主进程用 Zod 做运行时校验；渲染进程零 Node API。

当前版本：**v0.6.0**。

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
│  │  ├─ 题库/           # 行测 768 套 + 申论 1,652 套，每套 JSON+完整 PDF
│  │  └─ 题库答案及解析/  # 同结构答案镜像 + 答案 PDF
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
npm run db:generate  # drizzle-kit 生成迁移（schema 变更后）
npm run package      # 构建 + electron-builder 打 Windows NSIS 安装包
```

## 数据存放位置

- 安装版：`%APPDATA%/公考小究/gongkao.db`（Electron `app.getPath('userData')`），升级/卸载不丢数据。
- 开发/测试：可用环境变量 `GONGKAO_DB_PATH=/path/to/dev.db` 覆盖。
- 首次启动自动建表（幂等 DDL，见 `src/main/db/client.ts`）；`src/main/db/migrations/` 存放 drizzle-kit 生成的迁移文件供后续升级。
- 笔记全文搜索：FTS5 trigram 分词（中文子串可检索，≥3 字），更短关键词与旧库自动回退/迁移到 LIKE 语义。

## 内置题库与损坏恢复

- 安装包内置内容包（源文件在 `gongkao-app/历年试卷/题库/.build/发布包/fenbi-real-papers`）：**36 套国考行测真题（2008–2026）/ 3,280 道去重题 / 4,987 处内嵌图片**（含题干/选项/正确答案/解析/考点/卷面章节；1,510 道跨卷复用题通过试卷—题目多对多保留）。
- 省考等 765 套真实卷（88,918 题）的原始 JSON 与 PDF（765/765 对）按「考试类型/地区/年份」保存在 `gongkao-app/历年试卷/题库/`，不全部打入安装包。
- 首次启动自动校验并幂等导入；不会覆盖用户已有题目、作答、笔记或学习目标。
- 数据库损坏时进入恢复页，可从内置内容包、本地备份或已配置的 GitHub 私有仓库恢复；旧库只改名隔离不删除，恢复过程有进度与取消。
- 内容包只恢复题库；作答/笔记/目标需用本地备份。GitHub 令牌加密存储，应用只下载内容包，不上传用户数据。
- 来源与重建方式见 `gongkao-app/历年试卷/题库/README.md` 与 `gongkao-app/历年试卷/题库/内容包说明.md`；`starter` 包仅用于测试，不随安装包分发。

## AI 配置（可选增强）

`设置 → AI 配置`：支持 OpenAI 兼容接口 / DeepSeek / Ollama（本地模型）。API Key 经 Electron `safeStorage` 加密存储（DPAPI），渲染进程永远拿不到明文；调用在主进程发起，30 秒超时、最多重试 1 次，失败优雅降级为规则模式。
**未配置 AI 时，题库 / 组卷 / 做题 / 分析 / 笔记全部功能可用。**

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
