---
name: user-requirements-hard-rules
description: 公考小究的硬性需求（公考应用.txt §B 铁律 B1–B34、提示词 0–14、2026-12-02 口径、不处理事项）；改代码/修复前必读
metadata:
  type: project
  originSessionId: 7def2ebf-29fa-4350-8cc0-35306d57397f
  modified: 2026-12-30T11:54:01Z
---

# 公考小究 · 硬性要求（长期有效）

**权威原文**：`C:\Users\lmh12\Desktop\公考小究\公考应用.txt`（736 行：第 1 行 `@定时任务`；【2026-12-02 追加需求】；§A 现状快照；**§B 工程铁律 B1–B34**；§C 提示词 0–9；§D 提示词 10–14；§E 固定流程；§F 速查；§G 收工验收）。
**汇总稿**：`C:\Users\lmh12\Desktop\公考小究\docs\memory\USER-REQUIREMENTS.md`（§1 总纲、§2 铁律全文、§3 功能口径、§4 会话追加要求、§5 不处理事项、§6 协作方式、§7 检查清单）。
**口径变更/冲突裁定**：`gongkao-app\docs\2026-12-02-变更与文档冲突.md`（冲突 1–10）。

## 总纲
- 本地离线优先的公考/行测/申论刷题桌面应用（Electron 33 + React 18 + TS strict + Zustand + better-sqlite3/Drizzle + Tailwind/Radix + Recharts + TipTap + electron-builder NSIS）；界面参考粉笔电脑端、**去广告**；AI 可选增强、未配置时核心功能全可用。
- 技术栈硬性：TS strict（禁 any/@ts-ignore）、双 tsconfig、渲染进程零 Node API、IPC 类型安全（contract + Zod 校验 + preload 白名单，不暴露 ipcRenderer）。
- **不需要 Electron 沙箱**（sandbox:false；用户：「沙箱有关的可以删除」）。
- 「数据严禁编造」；「所有数字来自真实统计，不预估、不编造」。

## §B 工程铁律（B1–B34，违反即返工）
- 类型边界 B1–B5：strict + noUncheckedIndexedAccess；catch 用 unknown 收窄；渲染进程零 Node；preload 白名单；每条 IPC 入参 Zod 校验。
- **IPC 四件套**：contract.ts → schemas.ts → handlers → preload 白名单；并确认页面真的调用（后端实现但界面没入口 = 功能白做）。
- 读写形态 B6–B9：save/get 同形态 + 往返测试；全局统一「已作答」口径 `ATTEMPTED_SQL` / `question_latest_outcome`（仅浏览不写、不刷新 answered_at、不顶掉真实作答）；非提交路径（切题/收藏/存疑/错因）传 `userAnswer: null`，只有显式提交带答案。
- React B10–B14：StrictMode + 监听 cleanup；Layout 外路由自行加载 store；页面 setState 防御；两级错误边界；确认用全局 confirmDialog（X/Esc/遮罩/12 秒自动取消），**禁 window.confirm**。
- 数据导入 B15–B20：分批 200、可取消、进度事件、让出事件循环；每行 savepoint、失败回滚可追溯；大文件走主进程暂存+token；内容包只补不覆盖、失败/取消不写完成状态；损坏库先改名隔离绝不删除、失败回滚只删本次新建；**有图必须带图，禁止缺图入库**。
- 环境打包 B21–B26：禁 PowerShell 管道改中文源码；启动 Electron 前清 `ELECTRON_RUN_AS_NODE`；TEMP/TMP、ELECTRON_CACHE、ELECTRON_BUILDER_CACHE 指向项目 `.cache/`；打包输出固定 `release`（不建 release-v2/v3）；安装包必须从纯英文父目录启动；build ≠ package，出包后必须 `verify:package`。
- 验证 B27–B31：收工四关 typecheck → test → build → lint；界面改 `verify:ui`、出包 `verify:package` + `verify:packaged-main`；UI 核验不用固定 sleep（waitForSelector）；pageerror 必须视为失败；性能断言宽阈值、索引用 EXPLAIN QUERY PLAN。
- 协作 B32–B34：.agent-lock；每轮更新 PROGRESS.md / PITFALLS.md（现象→根因→做法→验证）；不关/重启 Edge、不复制 Cookie、只回传 127.0.0.1。

## 2026-12-02 追加需求 / 当前口径
- 题库分离：快速练习 / 智能组卷 / 历年试卷只用「历年试卷」源 JSON；专项练习只用「专项题库」（当前 0 题）。
- 智能组卷从行测全部 7,474 套源 JSON（768 真实 + 6,706 模拟 / 887,538 题位）随机抽题、不要求先导入；默认 20/15/30/10/35/20 共 130 题（政治理论20/常识15/言语30/数量10/判断35/资料20）；**120 分钟倒计时、延期判分（gradingMode deferred）**、统一交卷后判分。
- 快速练习单选一个模块，固定历年试卷；练习历史只显示真正开始作答的场次（空白卷不显示）；首页保留最近 5 场 + 「全部」。
- 首页专项练习固定行测 6 模块、申论 5 模块，多级考点直接展开（不藏入口）；**0 题节点也可点**并提示「暂无专项题目」；展开状态记住上次（localStorage `ui.topicTree.collapsed.v1`）。
- 错题/收藏/笔记按题卡片；解析下直接写笔记，3 秒/失焦/离开页面自动保存；一题一条（schema v9 唯一索引）；收藏/错题/笔记去重。
- **个人数据 JSON（方案 A）**：桌面 `gongkao-xiaojiu/user-data/`（manifest + sessions/... 分片）为真源；SQLite 只是可删除、可从 JSON 重建的运行期缓存；答题只写 SQLite，1.5 秒防抖增量导出，交卷/关闭/启动检查时导出；关闭前校验 manifest/sha256 并弹「保存完成」才允许退出（失败默认最小化）；干净退出且校验通过后可删 gongkao.db。
- 启动不遮挡：默认直接渲染首页，数据库检查/个人数据缓存重建后台执行，右上角小卡显示进度；只有真的损坏才进 RecoveryPage。
- 无情绪化：**取消背题模式**（schema v14 已迁移历史 study_mode）。
- 申论：固定 5 题（第 1 题 10 分、中间三题按字数 10–15 / 15–20 / 20–25、最后 35 分，总分 100；`shenlun_fixed` 方法）；主观题不自动判分；智能组卷固定 5 题各模块 1 题。
- 错题训练：答对后弹窗选择移出/保留（`wrong_book_overrides`，schema v13；覆盖写 `wrong-book-overrides.json`）；不重复做过的题（avoidDone 全量）+ 年份权重 + strictCount + subModuleCounts（言语 15/10/5、判断 10/10/10/5）+ 近 10 年优先。

## 用户明确「不处理 / 不是问题」
- **明文存储的安全问题不处理**（A-14；safeStorage 不可用时 `plain:` 降级保留，GK-45 已回退为 GK-52）。
- **按正确率自动组题不处理**（A-19；「出题难度/正确率范围」设置保留）。
- 历年试卷「查看详情」提前导入整卷 —— 不是问题，保留（GK-27）。
- 不要图片题统计；不要「两个标识」；不要 PDF（只有导出试卷时需要）。
- 隐藏路由 `/drills`、`/questions`、`/source-library` 暂时保留（冲突 6）。
- 待用户裁决：冲突 10「出题难度 / 正确率范围」（保留/改文案/删除）。

**Why:** 用户反复强调「按我的要求做」「不符合要求就回退」；这些是用户明确定下的口径，改动必须遵循。
**How to apply:** 改代码前先读 `公考应用.txt` §B 和 `docs/memory/USER-REQUIREMENTS.md` §5；按「先核实问题真实存在 → 修复必须符合要求 → 四关 + verify → 更新 PROGRESS/PITFALLS/IMPROVEMENTS」执行。参见 [[feedback-working-style]]、[[project-status-and-backlog]]、[[user-excluded-items]]。
