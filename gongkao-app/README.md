# 公考小究（GongKao Xiaojiu）

本地离线优先的公考 / 行测 / 申论刷题工作台。前端交互参考粉笔电脑端做题界面（去除广告与冗余信息），题库自主可控、数据分析深度可定制。

当前版本：**v0.7.4**。完整变更与「不同文件说法不一致」清单见 **[docs/2026-12-02-变更与文档冲突.md](docs/2026-12-02-变更与文档冲突.md)**。
未解决问题统一登记在 **[../问题追踪.md](../问题追踪.md)**，已解决/用户决定不处理的归档在 **[../已完成问题.md](../已完成问题.md)**。

**当前产品口径**：

- **题库分离**：快速练习 / 智能组卷 / 历年试卷只使用「历年试卷」源 JSON；专项练习只使用「专项题库」（当前 0 题，等待专项题库导入）。两者不混用。
- **首页专项练习**：行测固定 6 个模块（政治理论、常识判断、言语理解与表达、数量关系、判断推理、资料分析），申论固定 5 个模块（归纳概括、综合分析、提出对策、贯彻执行、文章写作）；申论页只保留「历年试卷 + 智能组卷」两张入口卡（不再显示「申论专项」卡），下方专项练习树照常显示；模块下直接展示多级标准考点，每个节点行尾都有「去练习」，0 题节点也可点击并提示「暂无专项题目」；展开 / 收起状态按上次记住。
- **启动不遮挡**：首页先显示；数据库健康检查/个人数据缓存重建在后台完成，右上角小进度卡提示，按钮和导航可用；只有数据库真的损坏才进入恢复页。
- **数据库纯缓存**：干净退出且 JSON 校验通过后可删除 SQLite；下次启动从桌面 `gongkao-xiaojiu/user-data` 重建。作答期间按防抖持续写 JSON，关闭只补最后增量。
- **考试规则**：历年试卷、智能组卷 120 分钟倒计时，时间到自动交卷；智能组卷交卷后统一判分；快速练习保持即时判分。
- **智能组卷规则**：题量强制；模块/子模块分布写入数据库；近 10 年优先；尽量避开做过的题；言语 15/10/5、判断 10/10/10/5。
- **统一做题**：移除独立背题模式；错题训练答对后可选择移出或保留；首页最近 5 场历史 + 全部；草稿纸全屏覆盖可画。
- **申论分值**：5 题固定 10 / 中间按字数 10-15·15-20·20-25 / 35，合计 100；主观题不自动判分。
- **源目录只读**：运行期不写 `历年试卷/`；图片缓存写 `%APPDATA%/公考小究/source-assets`；缺题只按本地源 JSON 补回。
- **加载顺序**：打开应用不导入题库；历年试卷列表只读 catalog；点开某套卷（查看详情/开始练习）时才读取该卷 JSON；智能组卷 / 快速练习按需抽样，只把选中的题写入运行期缓存。抽题池使用约 4.1 万条章节区间索引，额外内存约 5MB。
- **智能组卷**：默认从行测全部 **7,474 套源 JSON / 887,538 个卷面题位**（含 768 套真实卷与 6,706 套模拟卷）中，按「政治理论 20 / 常识 15 / 言语 30 / 数量 10 / 判断 35 / 资料 20」随机凑 130 题，不要求先导入。
- **快速练习**：自选题量与**单个**模块，固定从历年试卷抽题；题库区明确显示「历年试卷 / 不含专项题库」。
- **真题卷延期判分**：历年试卷整卷模式答题时只保存答案，不实时显示对错/解析；交卷后统一判分，答错才进入错题本。快速练习/专项练习仍即时判分。
- **成绩计算（按每套卷实际结构，统一 100 分制，不搞“每题 1 分”）**：行测优先使用内容包 `chapters.presetScore`（39 套真题每套合计 100），按「章节分值 ÷ 章节实际题量」逐题分摊；不同卷的模块题量不同，每题分值随卷面变化（如言语/判断 0.8、数量/资料 1.0、政治/常识 0.5 的卷面比例）。申论优先解析题干「（10分）」「（15分）」声明分值，再按卷面合计折算成 100 分制；行测、申论都是 100 分卷。无固定卷面的快速练习/智能组卷按模块权重折算成 100 分制。结果页同时显示百分制成绩与卷面得分。
- **自定义做题设置**：首页「自定义做题设置」弹窗可配置年份、地区、题量与出题难度（正确率区间）；背题模式已移除，专项练习与快速练习的入口各自独立。
- **练习历史**：默认只显示真正开始作答的场次，空白卷不显示；历史背题场次已迁移为普通做题记录。
- **JSON 真源**：`user-data/` 是个人数据权威源，SQLite 是可删除/可重建缓存；答题只写 SQLite，交卷/关闭/启动检查时导出 JSON。
- **错题 / 收藏 / 笔记**：统一为按题卡片（题干、选项、答案、解析、笔记），无广告、无独立标题；解析下方的笔记框 3 秒防抖、失焦或离开页面自动保存；同一道题只有一条笔记（schema v13 唯一索引，v10/v11 起沿用）。
- **个人数据 JSON**：安装器创建、应用启动时补建 Windows 桌面 `gongkao-xiaojiu`，按 `行测/申论`、`错题`、`收藏`、`笔记`、`练习历史` 分目录保存，可直接备份或换机复制。

此前已具备：真实离线题库内容包（39 套国考行测真题 2008–2027 / 3,491 道去重题；申论 1,652 套 / 5,943 道去重主观题）、数据库损坏恢复页、GitHub 私有仓库内容包下载、练习历史批量删除与类型 / 时间筛选、错题本排序与自定义日期范围、题库导出（JSON / CSV）与批量选择删除、数据库备份 + 安全恢复、真题卷按卷面模块顺序分节、题库标签筛选、标准考点联想、草稿纸撤销 / 重做与多色笔、分析页粉笔式三栏报告、首页行测 / 申论页签与试题搜索。

技术栈：**Electron + React 18 + TypeScript（strict: true, noUncheckedIndexedAccess）+ Zustand + SQLite（better-sqlite3 + Drizzle ORM）+ TailwindCSS + Recharts + TipTap**。所有 IPC 均有类型契约（`src/main/ipc/contract.ts`）并在主进程用 Zod 做运行时校验；渲染进程零 Node API。

## 启动桌面应用（不安装 / 已安装）

- **不安装，直接运行打包版**：双击项目根目录 **`启动公考小究.cmd`**，或
  `gongkao-app\release\启动公考小究.cmd`。它会启动 `release\win-unpacked\公考小究.exe`
  （已附带 `--no-sandbox --disable-gpu --disable-breakpad`）。
- **也可以直接双击 `release\win-unpacked\公考小究.exe`**：应用会从 exe 所在目录 / 当前目录逐级向上查找
  `历年试卷/题库`，因此能读到项目内的 **7,474 套行测 + 1,652 套申论**源 JSON。
  若本机在 Chromium 沙箱初始化阶段直接退出（受控环境的已知问题），请改用启动器——
  启动器会附加 `--no-sandbox --disable-gpu --disable-breakpad`。**本项目不需要也不启用 Chromium 沙箱**，
  这里只是规避「Windows 直接双击 exe 时默认沙箱先于应用代码初始化」的环境问题。
- **安装版**：运行 `release\公考小究-0.7.4-x64-setup.exe`（本机 NSIS 对父目录中文路径敏感时，
  先用 `release\install-from-ascii-path.cmd` 把安装包复制到英文路径再运行）。安装版只随包分发两个内容包
  （39 套行测国考真题 + 1,652 套申论），**不包含项目内的 7,474 套行测源 JSON**；要用全量源卷，请运行项目内的
  `release\win-unpacked` 版本，或设置环境变量 `GONGKAO_SOURCE_LIBRARY_ROOT` 指向 `历年试卷\题库` 所在目录。
- **双击 exe 报「找不到 ffmpeg.dll」**：说明该 `win-unpacked` 是打包中断/文件被占用后留下的半成品，
  缺少 Electron 运行时文件，不是应用代码问题。不要继续使用该目录；用安装包安装，或从
  `setup.exe` 内的 `$PLUGINSDIR/app-64.7z` 重新解出完整目录。`npm run verify:package` 第 12 项会检查
  `ffmpeg.dll / libEGL.dll / icudtl.dat / locales` 是否齐全。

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
>
> **题库不在源码包内**：源码压缩包/仓库默认只含源码与说明。首次使用先 `npm install`，
> 再双击根目录 `拉取题库.cmd`，或执行 `node ../tools/fetch-question-bank.mjs`，
> 从 GitHub 公开 Release 下载并校验题库（行测 + 申论）。

## 开发命令

```bash
npm run dev          # 开发模式（先自动校准原生模块，再 electron-vite dev）
npm run typecheck    # 主进程 + 渲染进程双端严格类型检查（必须 0 错误）
npm run lint         # ESLint（no-explicit-any / ban-ts-comment 均为 error）
npm run test         # Vitest 412 用例通过（59 文件通过 / 3 skipped；含真实 SQLite 集成/性能回归；先自动校准 Node 版原生模块）
npm run build        # 打包渲染产物（out/）
npm run cache:clean  # 查看 .cache 中可清理的打包/测试产物（--apply 需用 cache:clean:apply）
npm run package      # 见下方「打包说明」
```

## 数据存放位置（方案 A）

> **`user-data/` 是个人数据真源；SQLite 是可删除、可从 JSON 重建的运行期缓存。** 旧文档的「SQLite 主库 + JSON 镜像」已废弃。

- **个人数据真源**：Windows 桌面 `gongkao-xiaojiu/user-data/`（安装器创建、启动补建）：
  ```
  user-data/
  ├─ manifest.json                 # 版本 / 计数 / 每文件 sha256（最后写）
  ├─ sessions/<sessionId>/session.json  # 场次元数据
  ├─ sessions/<sessionId>/questions-*.json、answers-*.json  # 题目快照 / 逐题作答（约 1.5MB 分片）
  ├─ notes/question.json、other.json
  ├─ flags.json 或 flags/part-*.json    # 收藏 / 存疑（显式取消也保留；超过 2MB/2000 条分片）
  ├─ settings.json、goals.json、drills.json、essay-drafts.json、stats-snapshots.json
  ├─ ai-analyses.json、import-batches.json
  └─ questions/manual.json、edits.json、tags.json
  ```
- **可读派生视图**（不参与导入）：`行测/`、`申论/`、`错题/`、`收藏/`、`笔记/`、`练习历史/`。由 `user-data` 与源题库生成，方便直接打开查看。
- **SQLite 缓存**：`%APPDATA%/公考小究/gongkao.db`。答题先写 SQLite（`answer_records` 按题增量），变更按 1.5 秒防抖只重写本场/本集合的 `user-data` JSON，不再每题重写全部历史。
- **缓存生命周期**：干净退出且 JSON 校验通过后删除 db/wal/shm；下次启动从 `user-data` 重建。异常退出或选择「不保存直接退出」时保留数据库。
- **关闭应用**：先最小化，冲掉最后一个防抖窗口并校验 manifest/sha256；没有新改动时跳过全量重写，通过后弹出「个人数据已保存，可以安全退出」，用户确认才退出；失败恢复窗口并提示。
- **重建**：删除 `gongkao.db` 后启动，会从 `user-data` 重建会话、作答、笔记、收藏、目标、草稿、错题逐题覆盖等；源题库按需从 `历年试卷/题库/` JSON 重新导入。
- 开发/测试：`GONGKAO_DB_PATH=/path/to/dev.db` 覆盖缓存路径；`GONGKAO_PERSONAL_DATA_DIR` 覆盖桌面用户数据目录。
- SQLite schema v16（v10 延期判分 + v11 最近活动时间 + v12 暂停持久化 + v13 错题逐题保留/移出 + v14 移除背题模式 + v15 源索引 subject 命名空间 + v16 模块日粒度汇总表）：`practice_sessions.grading_mode`（真题卷 `deferred` 交卷后统一判分）、`answer_records.graded_at`（判分定稿标记）、`practice_sessions.last_active_at`（恢复未完成会话时排除离线墙钟时间）、`practice_sessions.paused_total_ms` / `paused_at`（暂停状态持久化）、`source_question_index.subject`、`module_daily_stats`（由触发器维护的模块日汇总）、`data_meta`。
- 笔记全文搜索：FTS5 trigram；`notes_question_target_uq` 唯一索引保证一道题一条笔记。

## AI 配置（可选增强）

`设置 → AI 配置`：支持 OpenAI 兼容接口 / DeepSeek / Ollama（本地模型）。API Key 经 Electron `safeStorage` 加密存储（DPAPI），渲染进程永远拿不到明文；调用在主进程发起，30 秒超时、最多重试 1 次，失败优雅降级为规则模式。**未配置 AI 时，题库 / 组卷 / 做题 / 分析 / 笔记全部功能可用。**

- 薄弱诊断报告：分析页数据组装为结构化 prompt → Markdown 报告。
- 错题深度讲解：单题「为什么错 + 正确思路 + 同类题注意点」。
- 申论评估：立意 / 结构 / 论证 / 语言四维度打分与建议。
- AI 优化选题：只允许 LLM 从现有题库中**选择**题目（不生成新题），返回 id 经白名单过滤。

## 题库数据格式（内容包 / 恢复用）

> 应用界面**不提供手工导入入口**：历年试卷、快速练习、智能组卷都直接从 `历年试卷/题库/` 的源 JSON 自动加载。  
> 下面的 JSON / CSV 结构用于内置内容包与数据库恢复，普通做题不需要手动导入。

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
npm run test                 # 679 个测试通过 / 95 passed files（3 skipped files，5 skipped tests；共 98 文件 684 用例；含真实 SQLite 集成）
npm run build                # 构建产物
npm run lint                 # 代码规范
npm run verify:preview       # 无头 Edge 截图 + pageerror 门禁
npm run verify:content       # 内容包 manifest / sha256 / 题量 / 题干唯一性
npm run catalog:sync         # 只检查 catalog 的 jsonFile / pdfFile 是否与磁盘一致
npm run catalog:sync:apply   # 写回 catalog：补 jsonFile、删除悬空 pdfFile
npm run verify:source        # 本地源题库：catalog / 源 JSON / 答案与解析完整性 / PDF 字段是否悬空
npm run verify:images        # 两个内容包 9,434 题 / 11,149 张内嵌图片：data URI 可解码、无远程图片残留
npm run verify:ui            # 真实 Electron 全链路套件（verify-live-app.mjs，默认可见窗口；42/44 passed，2 skipped，0 failed）
npm run verify:mock-ui       # 假 IPC 渲染层行为断言（25/25；仅布局/交互回归，不冒充真实验证）
npm run verify:all-buttons   # 遍历 15 个页面，点击所有可见按钮/勾选框/折叠项与全部 select 选项，零 pageerror（假 IPC 点击扫描）
npm run verify:recovery      # 12 项数据库损坏恢复全链路（真实 Electron + 6 万题压力包；行内 notice + 取消场景）
npm run verify:live          # 真实 Electron 全链路点击（含删除/排序/标签/日期/图片题/图片分类）
npm run verify:live:packaged # 对 release/win-unpacked/公考小究.exe 跑真实打包应用套件（默认可见窗口）
npm run verify:package       # 13 项安装包完整性检查（含解包 exe 真实无头启动）
npm run verify:packaged-main # 22 项「打包后的主进程真实运行」检查
npm run verify:all           # 以上 verify 一起跑（需先 build + package）
```

**`verify:live` 是真实点击层**：它自己启动真实 Electron 窗口（项目内独立 userData / SQLite），
通过 CDP + Playwright 用**真实鼠标点击/键盘**走完「导入 → 导航 → 题库详情 → 组卷做题 → 交卷 →
分析 → 错题本 → 笔记 → 设置 → 批量删除 → 分类/排序/标签筛选 → 图片题」。
加 `--exe=release/win-unpacked/公考小究.exe`（必须带等号）可对**打包后的 exe** 跑同一套断言；实际通过数需以当次运行结果为准。

**2026-12-31 v0.7.4 实测**：`verify:package` **13/13**、`verify:packaged-main` **22/22**（106 个 IPC handler）、`verify:live:packaged` **42/44 passed（2 skipped，0 failed，window=visible，app:info 版本 0.7.4）**；`verify:ui` **42/44 passed（2 skipped，0 failed）**；`verify:source` / `verify:content` / `verify:images` ALL PASS；`verify:mock-ui` 25/25；`verify:all-buttons` MOCK ALL PASS（15 页 / 1049 次点击 / 0 pageerror / 0 未声明 IPC）；`verify:recovery` 12/12；`verify:highlight` / `verify:splitter` PASS。安装包 **590,920,664 字节**，SHA-256 `5558c8a5c75e1ca7a6fec63481cd4305952c84d808f0c33ac149dae2a5772dcd`。
真实测试按用户 2026-12-31 要求采用打包 exe 可见窗口 + 真实鼠标/键盘点击 + 每步后台截屏检查（结果与截图见 `PROGRESS.md` 与 `tools/shots/real-student-fixes/`）。

**`verify:packaged-main`** 则用 `ELECTRON_RUN_AS_NODE` + 最小 electron 桩加载 asar 内真实 main bundle，
直接调用 106 个 IPC handler 完成「内容包首导/幂等 → 存题 → 答题 → 判分 → 交卷 → 分析 → 学习目标 →
考点对齐 → 旧 studyMode 忽略 → 删除场次 → 题库导出 → 内容包恢复不覆盖用户题」全链路，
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
- 应用图标已接入（`build/icon.png`，512×512；`build/icon-source.svg` 为源文件，勿当占位图）。

### 本机打包实测注意事项（2026-11-27）

- **打包输出目录固定为 `release`**（`electron-builder.yml` 已配置）。
  **不要再新建 `release-v2/v3/...` 之类的历史目录** —— 曾累计 3.5GB，且每个新目录的 `app.asar`
  都会陆续被 `smartscreen`/Defender 锁住，**删不掉、改名也不行**（详见 `CLEANUP-RELEASES.md`）。
- **asar 被占用导致覆盖失败时**：①`Stop-Process -Name smartscreen,公考小究` 后重试；
  ②仍失败就打包到项目内临时目录，只把 `setup.exe` 复制进 `release`（覆盖安装包不受已解包目录锁定影响）：
  ```powershell
  npm run cache:clean:apply
  npx electron-builder --win --config electron-builder.yml -c.directories.output=.cache/package-out
  Copy-Item '.cache\package-out\公考小究-*-x64-setup.exe' 'release\' -Force
  npm run cache:clean:apply   # 复制完立刻清掉临时目录，避免堆积 1.8GB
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
npm run verify:package        # 验证 release/（13 项，含解包 exe 无头真实启动）
npm run verify:packaged-main  # 验证「打包后的主进程真能跑」（22 项）
npm run verify:live:packaged  # 对打包 exe 跑真实窗口点击全链路（默认可见窗口）
```

`verify:package` 的 13 项断言：安装包存在且版本号正确 / 体积合理 / 从安装包解出主 exe /
exe 可执行（`--version`）/ asar 存在 / asar 体积 / **main+preload+renderer 三件套齐全** /
**近几轮修复的 23 个关键模块全部进包** / **打包的 renderer 与已验证构建文件名一致** /
**better-sqlite3 已 asarUnpack** / **真实题库内容包已随安装包分发** /
**Electron 运行时齐全（含 ffmpeg.dll / libEGL.dll / locales）** /
**解包后的 exe 在隔离目录真实启动并加载应用窗口**。

其中第 9 项抓过一个真实事故：改完源码重新 `build` 了但忘了重新 `package`，安装包里还是旧界面。
第 10 项则是最常见的「装完启动即崩」原因（原生模块没解包）。

### 关于「打包后双击运行」的说明（已实测，不再是推测）

本机**可以**启动 Electron 图形窗口，前提是解决两个环境门槛（详见 `PITFALLS.md` C5）：

1. 系统 `%TEMP%` 在受控会话中不可写 → 必须把 `TEMP`/`TMP` 指到项目内（`.cache/tmp`）；
2. Chromium 沙箱初始化被拦截 → 启动时加 `--no-sandbox`（本项目为个人离线应用，安装器快捷方式
   已通过 `build/installer.nsh` 自动附加 `--no-sandbox --disable-gpu --disable-breakpad`）。

**验证证据（2026-12-31 最终包）**：
- `verify:live:packaged` 对打包后的 exe 跑 **42/44 passed（2 skipped，0 failed，window=visible）**，`verify:ui` 对开发构建同套件；另有可见窗口真实点击手测（`.cache/manual-student/ui-driver.ps1`，真实鼠标/键盘 + 每步 PrintWindow 截图逐张检查）覆盖首页→历年试卷→导入→做题→答题卡→交卷→结果→复盘→设置大字号/夜间；
- `verify:packaged-main` 对打包 asar 的主进程跑 **22 项**，全部通过（**106 个 IPC handler**，含两个内容包 9,434 题的首导/幂等/恢复不覆盖用户题、整库导出取消路径）；
- `verify:package` **13/13**；`verify:recovery` **12/12**（真实损坏库 + 6 万题压力包，进度/取消/隔离/重试/行内 notice）；`verify:images` **ALL PASS（11,149 张图片）**；`verify:mock-ui` **25/25**；
- 安装包静默安装到真实目录后，**桌面快捷方式启动成功**（CDP 可连、界面正常加载），卸载亦正常。

**⚠️ 安装包路径限制**：本机 NSIS 安装器从**父目录含中文**的路径启动会直接退出（exit 2，无提示）。
因此 `release/` 里提供了 `install-from-ascii-path.cmd`：把安装包复制到
`C:\Users\<用户名>\gongkao-xiaojiu-setup.exe`（纯英文路径）再启动。详见 `release/安装说明.txt`。

**打包后的应用内置了 CDP 开关**，便于自动化点击验证：

```powershell
$env:GONGKAO_DEBUG_PORT = "9333"      # 必须在启动前设置
$env:GONGKAO_HEADLESS = "1"           # 可选：自动化冒烟时隐藏窗口，CDP 仍可连
$env:GONGKAO_AUTO_EXIT = "1"          # 可选：自动化验证关闭缓存清理时自动确认退出
$env:GONGKAO_USER_DATA_DIR = "C:\...\.cache\verify-userdata"   # 可选：隔离用户数据
& "release\win-unpacked\公考小究.exe" --no-sandbox --disable-gpu
# 然后用 CDP 连 127.0.0.1:9333 操作界面（node tools/verify-live-app.mjs --exe=... 已封装）
```

（打包后的 exe 会拒绝 `--remote-debugging-port` 这类未知参数，只能走环境变量；
但标准 Chromium 开关 `--no-sandbox` / `--disable-gpu` / `--disable-breakpad` 是接受的。）

## 内置题库内容包与损坏恢复

- 安装包内置内容包（源文件在 `历年试卷/题库/.build/发布包/fenbi-real-papers`，打包后位于 `resources/content-packs/`）：**39 套国考行测真题（2008–2027）/ 3,491 道去重题 / 5,386 处内嵌图片**（题干/选项/正确答案/解析/考点/卷面章节；资料分析、图形推理、图片选项与公式图片全部保留；1,527 道题被多套卷复用，共产生 1,694 个额外复用题位，通过 `paper_questions` 多对多关联）。
- 行测全部 **7,474 套 / 887,538 题位**的原始 JSON 按「地区 / 年份」保存在 `历年试卷/题库/行测/`（其中 768 套真实卷 / 89,313 题位，6,706 套模拟卷 / 798,225 题位；答案 JSON 在 `历年试卷/题库答案及解析/行测/`）。当前源目录未保留行测 PDF，界面会按 `pdfAvailable=false` 标记；内置内容包也不含 PDF。
- 申论内容包（`历年试卷/题库/.build/发布包/fenbi-shenlun`，打包后同样位于 `resources/content-packs/`）：**1,652 套申论卷 / 5,943 道去重主观题 / 5,763 张内嵌图片**（国考 41、省考 772、市考 29、选调 63、公安招警 17、申论小模考 730；全部年份 2008–2026）。源 JSON、参考答案与解析按 `历年试卷/题库/申论/` 与 `历年试卷/题库答案及解析/申论/` 保存。**当前内容包不含 PDF**；25 道导语母题不单独成题，源数据缺失的 495 题解析使用显式占位文本「（粉笔源数据未提供解析）」，不伪造内容；0 题缺参考答案。
- **一键从粉笔增量更新**：双击项目根目录 `一键更新粉笔题库.cmd`，或 `cd gongkao-app && npm run fenbi:update`（只更新行测/申论分别用 `fenbi:update:xingce` / `fenbi:update:shenlun`；环境诊断用 `fenbi:diagnose`）。自动枚举公开目录、比对本地缺失、复用用户已打开的 Edge 登录态抓取、落盘 JSON、更新目录/答案（PDF 可选，当前不保留）、重建内容包并校验；全流程日志与错误码见 `../docs/FENBI_UPDATE.md`。不会新开/关闭/重启 Edge，也不复制 Cookie。
- 来源与解析规则以 `历年试卷/题库/行测/catalog.json`、`申论/catalog.json` 为准（项目唯一题库源数据）。四份配套说明已按当前口径重建：`历年试卷/题库/README.md`（源题库总说明）、`内容包说明.md`（两个内容包）、`共享试卷说明.md`（多标签/多卷复用）、`完整性核对.md`（2026-12-02 核对快照）。本地校验：`npm run verify:source`；内容包校验：`npm run verify:content`（manifest / sha256 / 题量 / 每道题必填字段 / 题干唯一），图片校验：`npm run verify:images`。
- **题库从文件夹自动加载**：历年试卷 / 快速练习 / 智能组卷直接读取源 JSON，不需要事先导入；内置内容包随安装包分发，**只在数据库损坏恢复时由用户显式触发**。恢复导入在后台进行：界面立即可用，右上角显示小进度卡；完成时系统响铃并自动刷新当前页；不会覆盖用户已有题目/答案/笔记/目标。设置页不再提供内容包 / 仓库导入面板。
- 数据库损坏时进入恢复页：内置内容包 → 本地备份 / 已保存的 GitHub 私有仓库；**旧库只改名隔离**（`gongkao.db.corrupt-<时间戳>`），进度显示阶段/百分比/中文说明，可取消；内容包只恢复题库，作答/笔记/目标需从本地备份恢复。
- 已保存的 GitHub 私有仓库配置（owner/repo、分支、目录、fine-grained token）只用于恢复页下载内容包。令牌经 Electron safeStorage 加密，只写不读；**应用只下载内容包，不向任何服务器上传本地数据库/作答/笔记/令牌**。应用界面不再提供仓库配置面板。
- 测试用内容包位于 `tests/fixtures/starter`（18 道真实国考真题，`seedOnly`），只被自动化测试使用，**不在开发态扫描目录，也不随安装包分发**。

## 源题库目录（自动加载）

桌面端「历年试卷」页直接读取 `历年试卷/题库/行测/catalog.json`、`申论/catalog.json` 与各卷源 JSON（源目录有 PDF 时才提供 PDF）：
点击某套卷时自动入库并开始练习，界面不出现「导入」步骤；行测智能组卷 / 快速练习直接从全部源 JSON 抽题，不要求预先导入。
「地区题库」「题目管理」页面已从导航移除（仅保留隐藏兼容路由）；专项练习只统计专项题库，当前为 0 题。

