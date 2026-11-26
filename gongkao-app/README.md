# 公考刷题工作台（GongKao Practice Workbench）

本地离线优先的公考 / 行测 / 申论刷题工作台。前端交互参考粉笔电脑端做题界面（去除广告与冗余信息），题库自主可控、数据分析深度可定制。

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
npm run test         # Vitest 95 用例（含真实 SQLite 集成/性能回归；先自动校准 Node 版原生模块）
npm run build        # 打包渲染产物（out/）
npm run db:generate  # drizzle-kit 生成迁移（schema 变更后）
npm run package      # 见下方「打包说明」
```

## 数据库位置

- 安装版：`%APPDATA%/公考刷题工作台/gongkao.db`（Electron `app.getPath('userData')`），升级/卸载不丢数据。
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

## 打包说明

```powershell
. .\env.ps1        # 项目内隔离环境（npm/Electron/electron-builder 缓存全部落在 .cache/，不改系统环境）
npm run package    # electron-vite build + electron-builder → release/公考刷题工作台-x.x.x-x64-setup.exe
```

- `npmRebuild` 会自动把 better-sqlite3 按 Electron ABI 重建（走 prebuild-install 下载预编译包，本机无需 C++ 编译器）。
- 双 ABI 说明：`scripts/native-setup.mjs` 保证 `build/Release/better_sqlite3.node` 为 Electron 版（开发运行/打包用），
  `build/Release/node/better_sqlite3.node` 为 Node 版（Vitest 用，打包时被 files 规则排除）。
- 若 GitHub 证书链报 `unable to verify the first certificate`，env.ps1 已设 `NODE_USE_SYSTEM_CA=1`（Node 改用 Windows 系统证书库）。
- 应用数据（SQLite、AI 密钥）在 `%APPDATA%/公考刷题工作台/`，升级/卸载不丢数据；开发态经 `app.setName` 与安装态共用同一目录。
- 应用图标位于 `build/icon.png`（正式发布前建议替换为设计版图标）。

## 示例题库

`samples/示例题库.json`（18 题：行测五大模块 + 题组资料分析 + 多选/判断/填空/申论）可直接用「题库 → 导入题目」导入，
作为导入格式的模板与首次体验数据。

