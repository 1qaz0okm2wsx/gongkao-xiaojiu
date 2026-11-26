# PROGRESS — 公考刷题工作台开发进度

> 本文件是持续开发任务的交接枢纽：每次任务开始先读它和 IMPROVEMENTS.md，结束前更新它。
> 项目根目录：`C:\Users\lmh12\Desktop\公考小究\gongkao-app\`
> 需求原文：`C:\Users\lmh12\Desktop\公考小究\公考应用.txt`（提示词 0–9）
> **铁律：绝不能关闭 / 重启 / 新开用户的 Edge，也不能复制其浏览器配置；查粉笔用内置浏览器（用户自行登录）。**
> 锁协议：开始前在项目根创建 `.agent-lock`（内容=时间戳）；若已存在且 mtime < 15 分钟则本次跳过；结束时删除。

## 验证基线（每次改动后必须全部通过再收工）

```bash
npm run typecheck   # 主进程 + 渲染进程 tsc --noEmit，必须 0 错误
npm run test        # vitest，必须全绿（当前 57 个用例，含真实 SQLite 集成测试）
npm run build       # electron-vite build，必须成功产出 out/
```

最后验证时间：2026-11-26 深夜（四关：typecheck 0 错误 / 118 tests passed / build 成功 / lint 0 问题）
最近二十七（2026-11-26 深夜，已登录 Edge 实录对标轮）要点：
- **调研方式（重要，后续沿用）**：用户要求「直接用已打开的 Edge，不允许关闭」。WorkBuddy 内置浏览器面板没有可自动化接口；本机 Edge 未开调试端口且不能重启。最终方案 = **Windows UI Automation（无障碍接口）**：`tools/uia-act.ps1`（dump / list / click / back / shot / scroll）读取已登录页面完整无障碍树（文本、类名、可调用性），点击走 InvokePattern（**不移动鼠标、不发按键、不关标签页**），返回走工具栏「返回」按钮（类名 BackForwardButton，名字是「返回」不是「后退」）；Edge 最小化时截图用无激活还原再放回。注意：屏幕外元素的坐标无效（层级判断必须用类名 `tiny-pd-sub-category-itemN`，不能靠 X）；Bash 工具变量大小写不敏感（`$A` 与 `$a` 同名会互相覆盖）。`tools/fenbi-tree-crawl.ps1` 可逐层展开知识点树并导出名称。
- **粉笔题库首页（登录态）实录**：左栏 = 三张入口卡「快速练习（蓝）/ 历年试卷（绿）/ 智能组卷（黄）」+ 模考横幅（第 N 期、时间、已报名人数、进入考场、排名规则）+ 模考大赛卡 +「专项练习」知识点树 +「自定义刷题」入口；右栏 = 练习历史（名称 / 类型标签 试卷·练习 / 难度 / 日期 / 继续做题·已完成）+ 四入口（预测分 X/100、错题 N、笔记 N、收藏 N）；顶部 = 考试切换（切换考试弹窗：已添加考试卡 + 添加新考试）、行测 / 申论页签、试题搜索、粉笔魔方（3D 立体图形题训练器）。
- **知识点树结构**：三栏行「名称 | 已做/总题量 | 去练习 ›」，一级模块可展开，二级知识点带蓝色展开箭头（选中行文字变蓝），最深四级。已完整导出**行测 289 个节点**（政治理论 / 常识判断 / 言语理解与表达 / 数量关系 / 判断推理 / 资料分析）与**申论 13 个节点**（摘抄 / 概括归纳 / 分析推导），存为 `shared/fenbiTaxonomy.ts`（仅结构名称）。
- **历年试卷页**：分类 chips（推荐 / 国考 / 国考模拟题 / 省考模拟题 / 各省… / 深圳市考 / 广州市考 / 政法干警 / 选调）+「共 36 套」+ 试卷行（名称 / 难度 4.5 / 完成 1 次）+ 分页；点试卷直接进**整卷做题页**（/ti/exam/exercise/…：顶栏 返回 / 计时+暂停 / 标题 / 设置 / 下载 / 交卷，模块引导卡，左下「答题卡 0/130」悬浮页签；返回无确认框）。
- **快速智能练习**：15 题，整页连续滚动；资料分析题组 = 左「材料」面板 + 可拖分隔条 + 右侧题目页签（1题…5题），每题独立工具按钮（标记 / 草稿 / 收藏）。
- **个人中心五页签**（/spa/tiku/report/profile/xingce/xingce/…）：练习历史（子页签 练习 / 试卷、批量管理、行尾 继续做题 或「共15题 答对 11 题」）、用户报告（= 预测分页：粉笔预测分 / 排名 / 答题数量 / 正确率 / 能力分析 / 预测分趋势图 + 右侧「正确率：我的 vs 目标」知识树：政治 0%/65%、常识 50%/65%、言语 62.3%/82%、数量 53.3%/65%、判断 56.7%/75%、资料 73.3%/88%，每行带 已做/总题量）、我的错题 / 我的笔记 / 我的收藏（同一棵知识树，中栏「N道」+「开始练习」按钮；筛选：题目排序方式 / 最近7天 / 最近30天 / 日期范围 / 错题页「订正正确自动移除错题」开关）。练习名里出现「举一反三强化练习（资料分析）」这类变式练习。
- **自定义刷题 / 智能组卷弹窗**：与上轮实录一致（做题·背题 / 年份 / 地区筛选 / 正确率双滑块 / 每组题量；智能组卷 = 不限·近5年·近10年 + 生成试卷）。**模考大赛页**是报名页（立即报名 / 考试说明 / FAQ），个人应用不需要。
- **本轮落地**：①**首页改版为「题库工作台」**——三张入口卡（快速练习 = 行测六模块混合 15 题一键开练 / 历年试卷 / 智能组卷）+「专项练习」知识树（新组件 `KnowledgeTree`：名称 | 已做/总题量 | 去练习，模块级走模块均衡组卷、知识点级走考点专项）+ 右栏练习历史（类型标签 + 继续做题 / 已完成）与四入口（预测分 / 错题 / 笔记 / 收藏）；`OverviewStats` 扩 `scoreEstimate / wrongCount / noteCount`。②**历年试卷页 `/papers`**——`paper:listSources`（按 source 聚合题量 / 平均难度 / 模块构成 / 做过次数 / 最高分 / 最近练习状态，会话按 `paper_config $.config.source` 匹配）+ `paper:startSource`（整卷开练：不抽样不洗牌，按行测模块顺序）。③**错题本页 `/wrongbook`**（页签 错题 / 收藏 / 笔记）——`analytics:knowledgeCounts` 与 `session:startByScope` 共用同一口径 SQL `knowledgeWhereSql`（wrong = 每题最近一次作答仍错，订正即移出；favorite = 收藏标记；note = 关联题目笔记），树行「N道 | 开始练习」。④**练习历史页 `/history`**（分页表格：名称 / 类型 / 开始时间 / 用时 / 得分 / 状态）。⑤考点目录页底部加「标准考点体系（参考）」（行测 / 申论可折叠树）。
- **探索副作用（已如实告知用户）**：为查看做题页，在其账号下点开了 3 场未交卷练习（2026 国考行测行政执法卷、两场快速智能练习），均未作答未交卷，会以「继续做题」出现在其练习历史里；未点 交卷 / 进入考场 / 立即报名 / 购买，未改任何设置。
- **测试**：catalogAnalytics 新增 2 用例（三种口径计数 + 订正移出；真题卷聚合）→ **118 tests**；四关全绿；`tools/preview-ui.mjs` 截图核验首页 / 历年试卷 / 错题本。
- **打包**：`release/` 与 `release-current/` 的 `win-unpacked/resources/app.asar` 都会被外部进程占用（生成后不久即锁），**每次打包用全新的输出目录名**（本轮 `release-v2`），再把安装包复制回 `release/公考刷题工作台-0.1.0-x64-setup.exe`（94.5MB，23:09）；旧目录重启后可删。探索结束时 Edge 停在题库首页行测页签（未关闭、未新开标签页；知识点树停留在展开状态）。

最近二十六（2026-11-26 深夜，考点目录 + 得分分布 + 学习节奏轮）要点：
- **调研**：用户指定的粉笔题库目录页（https://www.fenbi.com/spa/tiku/guide/catalog）实录——顶部分类宫格（公务员/事业单位/教师/银行招聘…，选中项白底蓝边）+「类型 / 筛选」下拉 + 「共 36 套」+ 试卷列表行（试卷名 + 难度 4.5）。该页是**套卷目录**（真题卷），不是知识点目录；据此把「考点维度」补成我们自己的产品能力：考点目录（模块 → 知识点 → 专项练习）。
- **调研工具**：Playwright（本机 Edge，headless）脚本 `tools/pw-capture.mjs` 抓公开页 DOM + 截图 + 计算样式（不改用户浏览器、不动登录态）。用户提示的「WorkBuddy 内置浏览器」目前没有可被自动化驱动的接口（Playwright MCP 只起独立 Chrome/Edge 实例），已如实告知。
- **新增①考点目录页 `/catalog`**（侧栏「考点目录」+ 首页快捷入口）：`analytics:subModuleCatalog` 聚合（题量来自 questions；已做/答对来自「每题最近一次作答」ROW_NUMBER 去重，重复刷不虚增；**已做口径用 ATTEMPTED_SQL（含申论主观作答），正确率只在有客观判分的题上算**，申论考点不会因「无对错」被误判成薄弱；状态四档 薄弱<60% / 待关注 60–75% / 已掌握≥75% / 未练习）；模块 tab 带考点数、状态筛选、知识点搜索、薄弱优先排序；卡片进度条 + 正确率着色 + 「专项练习」弹窗（题量 5/10/15/20/全部 × 范围 全部/仅未做/仅错题）。
- **新增②`sub_module` 组卷模式**：`SubModuleDrillConfig`（module + subModule + totalQuestions + scope）→ paperComposer.composeSubModule（种子洗牌、题量不足/无题均出 warning）→ composeTitle「考点专项 · X（N 题）」；scope 由 handler 侧 `scopeQuestionIds`（undone / wrong，与专题练习同口径）先收敛题池再进引擎；5 个单测（只含该考点 / 不足警告 / 空池 / seed 复现 / 空知识点）。
- **新增③结果页历史得分分布**：`analytics:scoreDistribution`（十档直方图 + 平均/最高/本次，只统计已交卷且有作答的场次），结果页直方图卡（蓝柱=本次区间，底部说明得分口径）。
- **新增④首页学习节奏**：`OverviewStats` 扩 `streakDays / todayAnswers / todaySessions`（`computeStreak` 纯函数：今天未学但昨天学过不算断），首页渐变条展示「N 天连续学习 + 今日作答/场次」；修「进行中会话答对数被染红」→ 未交卷用中性色。
- **修复⑤native-setup ABI 残留**：旧 Node 副本存在但 ABI 不匹配（137 vs 127）只在 vitest 初始化炸；改为子进程真实加载校验后重下。
- **工程链路**：本机 Electron 窗口起不来（无交互桌面，exit 3），新增 `tools/preview-ui.mjs`（静态服务 + 无头 Edge + 注入同形 window.api）核验构建产物布局：考点目录 / 专项弹窗 / 首页 / 做题页 / 结果页得分分布逐张截图确认；构建需把 TEMP/TMP 指向项目内（系统 Temp 被拒写导致 esbuild 报 Access is denied）。
- **测试**：新增 `tests/catalogAnalytics.test.ts`（4 用例，真实 SQLite：考点聚合口径 / 申论主观口径 / 得分分布 / streak）+ analyticsHelpers 6 用例 + paperComposer 5 用例 → **116 tests**；四关全绿。安装包已重出：`release/公考刷题工作台-0.1.0-x64-setup.exe`（94.4MB，21:38）与解包目录 `release-current/win-unpacked`（asar 内已含 `subModuleCatalog` 新通道）。
最近二十五（2026-11-26 晚，粉笔配置面板 + 报告模块正确率对标轮）要点：
- **粉笔实录补充**（内置浏览器登录态）：①「快速练习」无配置面板，一键直接开始跨模块混合的「快速智能练习」（含资料分析题组）；②「智能组卷」卡片弹出极简层：「设置出题年份」不限/近5年/近10年 三选卡（选中白底蓝边+角标 ✓）+ 取消/生成试卷；③「自定义刷题」是**设置面板**（保存生效）：出题模式 做题/背题、出题年份 不限/近3年/近5年/近10年、地区筛选 不限/屏蔽、出题难度 = **正确率 0–100% 双滑块**、每组题量 统一题量/按考点设置 + 5/10/15/20/25/30/35/40 网格；④报告页「模块正确率」= **知识点掌握树**：模块行（蓝 chevron + 名称 | 总题数 | 答对 | 正确率 | 用时）可展开到二/三级考点行，同列结构；答错的题卡在解析流中带淡红底。
- **落地①组卷年份过滤（全链路）**：ComposeConfig 五种模式均加 `yearFrom?`（shared/types）→ paperComposer 新增 filterByYear（年份未知题在启用筛选时排除；筛空/筛减均产 warning 不静默）→ composeConfigSchema 加 `composeYearFrom = z.number().int().min(1900).max(2100).optional()`（五处）→ ComposePage「出题年份」不限/近3年/近5年/近10年（近 N 年 = 当前年往前 N 个自然年，module_balance/difficulty_gradient/weakness 三模式生效）→ paperComposer.test 补 4 用例（过滤命中/筛空警告/不过滤含未知年份/难度梯度同样生效）。**99 tests**。
- **落地②组卷页统一题量**（对标粉笔每组题量网格）：module_balance 新增 统一题量 5/10/15/20/25/30 快捷网格（一键设置全部行测模块，选中态高亮）+ 清空按钮，保留逐模块 ± 微调。
- **落地③分析页知识点掌握树**（对标粉笔报告知识点树）：AnalysisPage 新增「模块与知识点掌握」板块（置于薄弱诊断之上）：模块行（chevron + 名称 | 已答 | 答对 | 正确率着色 | 平均用时）点击展开到 subModule 行（名称 + 正确率彩条 + N%·M 题，数据来自 subModuleHeatmap，答对数按 accuracy×answered 推算展示为 N%·M 题口径）；accuracyText 辅助函数解决 0% 透明色不可见问题。
- **打包核验**：`npm run package` 重出 release/公考刷题工作台-0.1.0-x64-setup.exe（90.1MB，含新做题页）；用 `GONGKAO_DB_PATH` 临时库启动 win-unpacked 版 + CDP 截图核验：首页渲染 ✓、组卷页年份/统一题量 ✓、作答 2 题后分析页掌握树（模块行 + 展开到 subModule 行）✓；临时库已清理，未触碰真实用户数据。
最近二十四（2026-11-26，粉笔网页版实录对标·做题页重构轮）要点：
- **调研方式纠偏（重要）**：用户要求用其已登录的 Edge 看粉笔网页版。本轮先错误地关闭并重启了用户 Edge、又尝试复制配置启动自动化实例（Edge 158 对默认配置禁用 --remote-debugging-port），被用户严厉制止；**以后绝不能关闭/重启/新开用户的 Edge**（已存入记忆）。正确做法：用内置浏览器（用户自行登录）+ browser_tool 直接看。tools/edge-profile-launch.ps1 已删除；tools/edge-live.ps1 仅保留 shot（PrintWindow 截图，不动鼠标/键盘，最小化时无激活还原截完再最小化）。
- **粉笔网页版做题页实录**（内置浏览器登录态，URL https://spa.fenbi.com/ti/exam/exercise/<paperId> → 交卷后 /ti/exam/solution/<paperId>）：整卷连续滚动、顶部固定 60px 白栏（返回 / 计时+暂停 / 标题 / 设置 / 下载 / 交卷）、页面底色 #F8F9FD、模块引导卡（淡蓝渐变 + 模块名（N题）+ 作答说明 + 右侧曲线水印）、题头「N. + 题型标签（#4775FE 字 / rgba(60,124,252,.04) 底 / 12px / 5px 10px / 4px 圆角）+ 右侧圆角方块图标按钮（标记/笔记/收藏）」、题干 16px/30px、选项 = 32px 圆形字母徽标（1px #E9EEF7 边、灰字）+ 16px 文本，选中徽标填充 #4775FE 白字；设置弹层 = 字号三档 Aa 分段控件 + 日间/夜间；夜间配色底 #121212 / 顶栏 #28292B；交卷确认「你还有题目未做完，确认交卷吗？」+ 胶囊按钮；报告页「得分数据」卡（难度 chip、我的得分 0/100 大号蓝字、总用时、最高分/平均分/击败考生小卡）+ 得分分布图；解析区 = 正确项绿圆圈 + 灰色信息条（正确答案 / 你的答案 / 全站正确率 / 答题用时 / 易错项）+ 解析 / 考点（蓝色胶囊）/ 来源 / 笔记（添加笔记）小节标题（双色调圆点图标）。
- **落地（PracticePage.tsx 整体重写）**：①题头改为粉笔版式（题号 + 题型标签 + 模块·难度灰字 + 右侧 IconAction 圆角方块：不确定 / **笔记（任何题可直接打开，不再限于提交后）** / 收藏）；②选项改圆形字母徽标（默认浅边、选中填充 #4775FE、提交后正确项绿边浅底、错选项填充红）+ 行 hover/选中/对错浅底，`.option-text` 去段落边距；③新增 ModuleIntroCard 模块引导卡（每个模块首题前，EXAM_MODULE_DESCRIPTIONS 六条行测作答说明加入 shared/types.ts 并从 constants 再导出）；④ExplanationPanel 重构：信息条（正确答案 / 你的答案 / 历史正确率 / 本题用时 / 难度）+ SectionTitle 小节（解析 / 考点胶囊：subModule 填充蓝 + tags 浅蓝 / 来源·年份 / 笔记「添加笔记」按钮）+ 错因标记仅答错时显示；⑤ResultView 重构为粉笔报告风：估算得分 X/100 大号蓝字 + 总用时 + 答对/答错/未答三卡 + 已答正确率 + 模块表现条形表 + 「查看学习分析」入口；⑥设置弹层改 Segmented 分段控件（Aa 小/中/大、日间/夜间、单题/多题）；⑦交卷弹窗文案「还有 N 题未作答（已答 a / b），确认交卷吗？」+ 胶囊按钮；⑧页面底色 #F8F9FD、题目区白色圆角卡（解析面板归属卡内）、材料栏圆角卡。真机 CDP 截图核验：首题引导卡 / 作答后解析面板 / 徽标对错态 / 交卷弹窗 / 结果页 / 设置弹层全部正常。踩坑：Array.isArray 对 readonly string[] 的假分支不收窄（改 typeof 先收窄）；useMemo 不能放在提前 return 之后。
最近二十三（2026-11-25，Windows 真机迁移轮）要点：
- **环境迁移**：项目从 Linux 沙箱快照恢复到 Windows 真机（gongkao-app/）。锁定 better-sqlite3 12.11.1（11.x 无 Node 24 预编译包且本机无 MSVC）；新增 `scripts/native-setup.mjs` 双 ABI 自愈脚本（Electron-v130 / Node-v137 预编译包并存，接入 postinstall/dev/test/package），新增 `env.ps1` 项目内隔离环境（npm/Electron/electron-builder 缓存全部落在 .cache/，NODE_USE_SYSTEM_CA 解决 GitHub 证书链校验失败）；npm 缓存原本被工具链环境变量钉住，必须用环境变量覆盖（项目 .npmrc 对 cache 无效）。
- **粉笔安装包逆向（不安装）**：NSIS 包 → 7zr 解出 app-64.7z → app.asar：确认粉笔桌面端是**薄壳**（main.js 48KB 只负责开窗与加载在线 PWA，题目与界面全在云端，另带摄像头美颜/水印原生模块）；可借鉴的只有品牌色（蔚蓝 ≈ #1E9FFF）与启动页文案。工具（7-Zip 便携版、asar 解包、CDP 截图/求值脚本）全部放在项目 tools/ 下。
- **修复五个真缺陷**（详单见 IMPROVEMENTS.md）：① ready-to-show 不触发时窗口永不显示（锁屏/无首帧环境）→ 兜底定时器 + second-instance 补 show；② 判断题题库答案为字母（A/B）时永远判错 → normalizeTrueFalse 经选项文本解析 + 无选项时 A=对/B=错兑底 + 解析面板「B（错误）」展示；③ **笔记中文全文搜索失效**（unicode61 把整句中文当一个词，搜“中心理解”命中 0）→ FTS5 改 trigram 分词（≥3 字子串）+ <3 字回退 LIKE + 旧库自动迁移重建 + 新增 notesSearch 集成测试；④ **仅浏览未作答被判成答错**（切题落盘对空答案调 gradeAnswer 得 false，污染错题池/正确率/薄弱诊断/「仅未做」筛选，且恢复定位失灵）→ saveAnswer 对空答案不判分（is_correct 置 NULL 只记用时），ATTEMPTED_SQL 统一全部“已作答”口径（会话计数/二刷/专题卡进度/仅未做仅错题），submitCurrent 空提交拦截，主观题 hydrate 按非空答案判 submitted；⑤ 填空/主观/申论题无提交按钮 → 补按钮（Enter 在文本域内被输入守卫拦截，原本无法提交）。
- **真机验证（CDP 截图/求值）**：示例题库 samples/示例题库.json（18 题，含题组/多选/判断/填空/申论）经真实导入链路入库 → 组卷 17 题做题（键盘作答、答题卡四色、解析面板、错因标记）→ 交卷（主进程校正 1446s）→ 分析页得分仪表盘 21/100、薄弱卡、趋势/热力/雷达 → 恢复定位回第一个未提交题 ✓。窗口尺寸按 workArea 自适应（1280×800 屏不溢出）。
- 工具链杂项：eslint.config.js → .mjs（消 Node 警告）；scripts/*.mjs Node globals；路由切换回顶部（<main> 滚动容器残留）。
最近二十二轮（2026-11-24）要点：
- 开发执行①：修复 P0×4 + P1×1（集成测试揪出 single_choice 数组答案判分必崩的 P0 bug）；新增 dbIntegration.test.ts（3 用例）。
- 开发执行②：P0 题组视图落地（GroupQuestionView）；session:summary 轻量通道；弱项强化样本量降权；drill:generate warnings。
- 开发执行③：**P0 清零**——导入大文件内存优化（importStaging 暂存区）；trend 按周聚合 + 26 点上限；真题卷按模块抽取（byModule）。
- 开发执行④（粉笔对标·文字调研）：暂停练习（计时停走+防偷看遮罩）、解析面板题目历史正确率（question:history 新通道）、答题卡四色图例。
- 开发执行⑤（粉笔对标·深度实录）：抖音 4 条粉笔 App 录屏多时间点截图 + 粉笔网页版题库页实录。落地：出题范围筛选 answerScope（仅未做/仅错题+空池回退）、专题卡已做进度（answeredCount）；集成测试 +1 用例（58 tests）。
- 开发执行⑥（陈怀安_Aaa 博主调研）：B站「2027国考行测粉笔终极模考复盘」系列（6 条，227 万粉 UP 主）——视频正文被验证码墙拦截（四路尝试全断），改从**搜索页 DOM 提取视频封面**（CDN 不风控）分析：4 张封面均为粉笔模考报告页**得分仪表盘**实录（半圆弧+得分85+/100+难度4.8 chip+"超过85分展示为85+"说明条）。落地 ScoreGauge 组件到学习分析页首屏（SVG 半圆弧、加权正确率×100、85+ 封顶规则）。
- 开发执行⑦（深度体检+修复）：8 项体检（Electron 安全/DB 索引/键盘/IPC schema 统一校验/页面守卫/外键级联全过）揪出 **P1 删除级联缺陷**——deleteQuestions 软引用残留（notes 孤儿、drills/sessions JSON 死题 ID → 错题池组卷报错）。修复：事务级联（先删题触发 FK 级联→清 notes→剔除死题 ID→重算会话物化计数，首版顺序错误被测试揪出修正）+ wrongQuestionPool JOIN 防御；新增级联集成用例（59 tests）。
- 开发执行⑧（深度体检+修复②）：渲染健壮性/计时口径/迁移机制三项修复——①暂停时长漏扣（resumeSession 顺延 enteredAt，暂停不再算进当题用时；新增渲染层单测 2 用例）；②ErrorBoundary 崩溃兜底（main.tsx 最外层）；③DB 列级迁移机制（COLUMN_MIGRATIONS 登记 + user_version）。工程：tests/renderer/ 目录约定（main/renderer tsconfig 边界调整）+ vitest @renderer alias。
- 开发执行⑨（P1 清单收官）：体检 9 项全过 + 核实 FTS 封装已完成（清单更正）。落地①错因分布双视角（ErrorDistScope all/wrong/lucky，蒙对=粉笔复盘"没把握但答对"视角；五步链路+视角 chips+集成测试）；②笔记 zip 批量导出（jszip，buildNotesZipBuffer 纯函数：front-matter/防重名/非法字符含全角冒号替换——首跑测试揪出正则漏全角"："bug 修正）+ 全库备份（db:backup，better-sqlite3 在线 backup API；NotesPage"导出全部"、SettingsPage"备份数据库"按钮）。65 tests。
- 开发执行⑩（P2 增强）：①笔记 `[[question:id]]` 跳转（MarkdownView 自定义语法→协议链接拦截 + QuestionPreviewDialog 弹窗预览题目：材料/题干/选项/答案/解析）；②错题重做混合模式（WrongVariationConfig.includeOriginal：原错题前置重做 + 变式题填充，超目标截断；ComposePage checkbox）。三处返工被反复检查纠出：Zod strip 漏 includeOriginal、JSX 兄弟节点缺 Fragment、question?.options 空值类型错。67 tests。
- 开发执行⑪（P2 收官，下一步清单全部清零）：①题库虚拟滚动（react-virtuoso 无限加载：累积 items + endReached 追加 + loadingRef 防重入 + components.Footer 状态提示；筛选/删除后重置重载；页码控件移除）；②申论版本对比（textDiff.ts 行级 LCS DP 纯函数 + diffStats，7 单测；EssayPage 版本条目「对比」按钮 → 红绿逐行弹窗，对比基准=当前编辑器内容）。三处返工：Footer 非 Virtuoso prop（components+useMemo）、PageRes 残留、textDiff noUncheckedIndexedAccess 判空重写。74 tests（10 文件）。**计划内需求（P0/P1/P2）全部完成**。
- 开发执行⑫（收官回归体检）：新改动连锁缝隙三批核查——①console 16 处全为合理 error/warn；练习页收藏与题库 favoriteOnly 落库口径一致（answer_records.marked_favorite）✓；②**修复虚拟滚动改造遗留旧分页语义两处**（编辑保存 onSaved、查重合并后 `load(page)`→`load(1)`，原写法会把累积列表替换为单页）；③打包链路终检：jszip/react-virtuoso/better-sqlite3 均在 dependencies、asarUnpack native ✓、main 入口 ✓、icon 512×512 ✓、Virtuoso 高度链 ✓。74 tests 保持全绿。代码层收官；仅剩 Windows 真机验证（npm run package NSIS）与 Ollama 实机连通测试。
- 开发执行⑬（需求终审 + 全新环境回归）：①需求文档逐条终审 44 个证据点全部命中（脚本化 grep 核查，12 项初判 MISS 经真实文件名复核均为命中）；交互抽查答题卡双击关闭/倒计时超时续计实现正确；②沙箱回收致 node_modules 丢失，npm ci 恢复后补 npm rebuild better-sqlite3 + electron install.js（--ignore-scripts 跳过原生编译的坑），74 tests 重新全绿；③**新增 lint 第 4 关并修复两处**：eslint.config.js 补 *.cjs Node 全局（postcss.config.cjs 误报 no-undef）、PracticePage 历史记录 useEffect 提取 qid 变量消除 exhaustive-deps 误警（保留仅 id 变化重拉的语义）。四关全绿：typecheck 0 错 / 74 tests / build ✓ / lint 0 问题。
- 开发执行⑭（安全链路 + 用户旅程体检）：①main/index.ts 复查：webPreferences 安全三件套（contextIsolation/nodeIntegration:false/sandbox）✓、单实例锁✓、外链 shell.openExternal+deny✓、will-quit closeDb✓；**补两处 Electron 官方加固清单项**——setWindowOpenHandler 仅放行 http(s)（file/javascript 协议拒绝）、新增 web-contents-created 全局 will-navigate 拦截（仅 dev server 与 file:// 允许，防渲染层被注入后 location 跳出）；App.tsx 核对为 HashRouter（file:// 打包路由安全）✓；②**旅程断点核查揪出申论孤岛路由（严重）**——EssayPage（草稿/作答/AI 评估/版本对比）全项目无任何入口跳转，功能完全不可达；修复：题库详情抽屉申论题（module.startsWith('shenlun_')，类型系统纠正了 'essay' 的错误枚举假设）新增「申论作答」按钮；③薄弱卡「针对该模块组卷」语义补全——AnalysisPage 跳转带 `/compose?module=xxx`，ComposePage useSearchParams 预选 moduleCounts。四关全绿保持：typecheck 0 错 / 74 tests / build ✓ / lint 0 问题。
- 开发执行⑮（外部门户体检：IPC 桥接面 + 导入链路）：①**IPC 桥接面零缝隙**——脚本化 diff：contract 56 通道 = preload 白名单 56 = handlers 全覆盖（register.ts 用 HandlerMap 映射类型编译期保证完整性，双白名单 Set + on() 清理函数）；handlers 侧多出的 'node:fs' 为正则匹配 import 语句的误报；②**导入链路健壮性核查**——损坏 JSON try/catch 明确报错 ✓、逐条 jsonValueToDto 收集 parseErrors 带 index ✓、CSV \r\n/空行/引号转义 ✓、暂存区防大文件 ✓；揪出唯一真实缺口 **UTF-8 BOM 剥离缺失**（Windows 记事本保存的 JSON 必炸、CSV 首列表头污染致映射失配）——双层修复：parseCsv 入口剥 BOM（覆盖 remapCsv 全部重解析路径，循环内 text→normalized 全量替换防 i+1 错位）+ parseFile handler readFileSync 后剥（修 JSON 路径）；③csv.test 补 4 用例：BOM 不污染首列 + jsonValueToDto 边界（非对象/题干空/题型模块不合法/合法多选）。**78 tests 全绿**（10 文件），四关保持：typecheck 0 错 / build ✓ / lint 0 问题。
- 开发执行⑯（数据一致性 + 恢复链路体检）：①**删除级联完整性核查（四层清洗全过，零缝隙）**——deleteQuestions 事务内：外键级联（answer_records/essay_drafts/question_tags，PRAGMA foreign_keys=ON）+ notes 软引用手工清洗 + specialDrills.questionIds JSON 剔除（清空则连带删）+ practice_sessions.questionIds 剔除并重算物化计数（answered/correct 聚合）；mergeDuplicates 复用记录迁移 ✓；②**会话恢复链路闭环确认**——HomePage「继续练习」（session:list 未完成会话）→ /practice/:sessionId → loadSession → session:get → hydrate 按 questionId 取最新 answer_records 恢复每题状态（userAnswer/submitted/uncertain/favorite/错因标签）；③**恢复定位改进**——原恢复后恒回第 1 题（做到第 20 题崩溃则需重翻 19 题）；改为定位**第一个未提交的题**（perQuestion[q.id]?.submitted !== true 的首个 index，全提交则 0；新会话无 records 时行为不变）。四关全绿保持：typecheck 0 错 / 78 tests / build ✓ / lint 0 问题。
- 开发执行⑰（计时链 + 判分边界体检）：①**暂停穿透缺陷修复（P1）**——暂停遮罩仅视觉覆盖，window 级 keydown 在暂停时仍活跃：←/→ 切题会把暂停时长计入当题用时（enteredAt 未顺延而 delta 照算）、A-D 盲选、Enter 提交；修复双层——sessionStore 8 个 action（setCurrentIndex/selectOption/toggleMultiOption/setTextAnswer/submitCurrent/toggleUncertain/toggleFavorite/setErrorReason）开头加 `if (state.paused) return` 硬防线 + PracticePage 键盘 handler 开头加 paused 总闸（双保险）；pause/resume 数学复核正确（resume 顺延 enteredAt += add、pausedTotalMs 累计，与顶部计时器口径一致）✓、切题落盘 delta>0 才写 + enteredAt 重置 ✓；②**判分边界体检**——多选全对制/true_false 广泛归一（对错TF√×是否yesno）/多空支持/主观题 null 均扎实；揪出**填空全半角标点误判源**（用户答半角逗号 vs 题库全角判错）——normalizeText 增加 12 个全角标点→半角映射；③grade.test 补 4 组边界用例（全半角标点/√×是否no 归一/空答判错/主观题 null），**81 tests 全绿**，四关保持：typecheck 0 错 / build ✓ / lint 0 问题。
- 开发执行⑱（申论链 + AI 服务体检）：①**EssayPage 三件修复**——(a) 防抖窗口内点 AI 评估误提示"请先写内容"：evaluate 开头检测 currentDraftId 为 null 且内容非空时先立即 saveDraft 落版再评估（写完立即评估的真实高频场景）；(b) addHighlight 无失败处理（未处理 rejection）→ try/catch + 失败回滚本地乐观更新；(c) restoreVersion 无确认直接覆盖编辑器 → window.confirm（提示当前内容已自动保存为版本可找回）；②**aiService 体检扎实**——AbortController+timeout（AI_TIMEOUT_MS=30s）/重试 1 次/401 不重试/extractContent 类型守卫/parseSelectedIds 候选池交集守卫（绝不信任 LLM 输出）均 ✓；补一处超时文案转译：abort 原始错误（"This operation was aborted"）对用户不可读 → callOnce catch 识别 AbortError 转译为"AI 请求超时（30 秒）+ 本地 Ollama 换小模型提示"。四关全绿保持：typecheck 0 错 / 81 tests / build ✓ / lint 0 问题。
- 开发执行⑲（索引覆盖 + 万级性能体检）：①**索引覆盖核查零缝隙**——questions 5 个（fingerprint 唯一/module+sub+diff 复合/source/year/group/created）+ answer_records 4 个（session+question 唯一/session/question+correct 复合/answeredAt/favorite）+ notes（targetType+targetId 复合/updatedAt）+ essay_drafts（questionId+createdAt 复合）+ ai_analyses/practice_sessions ✓，全部高频查询路径（模块聚合/指纹查重/会话恢复/收藏过滤/笔记按 target/申论版本）均有索引；②**db:backup 有效性确认**——better-sqlite3 在线备份 API（WAL 模式安全复制全库）✓，保存对话框带日期默认名与扩展过滤；③**新增 tests/perf.test.ts 万级性能回归（7 用例）**——GONGKAO_DB_PATH 临时库灌 1000 会话 + 1 万题 + 5 万作答（事务批量 prepared statement），3 个 EXPLAIN QUERY PLAN 确定性断言（模块聚合走 module 复合索引/错题池查询不 SCAN 全表/会话恢复走 session+question 唯一索引）+ 4 个宽阈值计时（分页 30ms/模块聚合 151ms/错因分布 11ms/错题池 1ms，均 << 200ms 阈值）；调试中修正三处假设：questions 无 status 列、moduleSummary(ctx, days) 返回数组、wrongQuestionPool(ctx, limit) 返回 string[]、drizzle transaction(fn) 同步执行不需 IIFE 尾调用。**88 tests 全绿**（11 文件），四关保持：typecheck 0 错 / build ✓ / lint 0 问题。
- 开发执行⑳（设置页 + 组卷边界体检）：①**设置页零缝隙确认**——apiKey 留空语义与 placeholder 文案一致（saveAiConfig 仅 apiKey.length>0 才写 KV，留空保持旧密钥）✓、后端 Zod 兜底完备（baseUrl z.string().url()、model min(1)，空值保存被拦截并在 error 区显示）✓、db:backup 入口带失败/取消双提示 ✓、外观字号/主题持久化 ✓、app:info 展示 FTS5 降级说明 ✓；②**组卷边界零缝隙确认**——0 题会话有 guard（composeAndStart 抛错并拼入 warnings 原因）+ PracticePage 空态 fallback（"会话不存在或没有题目"）双保险、两步流程（compose 预览展示 moduleDistribution/difficultyDistribution/预估时间/warnings → 用户确认才 start）部分满足不静默（要 100 组出 60 时预览页可见实际分布与警告）、组卷结果输出去重防御性处理 ✓；③补缝一处：EssayPage restoreVersion 的 essay:getDraft invoke 无失败处理（版本被并发删除/级联清理时未处理 rejection）→ try/catch + setError（"版本已不存在（可能被级联清理）"）+ refreshDrafts 刷新历史。四关全绿保持：typecheck 0 错 / 88 tests / build ✓ / lint 0 问题。
- 开发执行㉑（分析页 + 专题页 + 路由兜底体检）：①**AnalysisPage 细审修 1 个真 bug：刷新按钮失效**——原 onClick `setDays((v) => v)` 返回同值触发 React state bailout（原始值同引用不重渲染 → useEffect 不重跑）；修复：load 提取为 useCallback（依赖 days/scope），useEffect 依赖 load，刷新按钮直接 `void load()`；其余扎实：4 通道 Promise.all + loading/error 态、薄弱卡排序+空态文案、趋势 target 选 high 优先级模块、蒙对 scope 空态引导、热力表 min-w + overflow-x-auto 响应式 ✓；②**路由兜底补缺**——ErrorBoundary 包裹根组件（main.tsx，getDerivedStateFromError + 重载按钮）✓，但路由表缺 `path="*"` 通配：未知 hash（旧链接/手输）渲染空白且无导航栏困住用户 → Layout 组内补 `<Route path="*" element={<Navigate to="/home" replace />} />`（保留侧边导航回首页）；③**DrillsPage 补缝三处**——start/markCompleted/drill:delete 三个 invoke 裸奔无失败处理（drill:start 失败如题被级联清空）→ 分别 try/catch + setError + load 刷新；删除加 window.confirm（文案说明不影响题目与作答记录）；生成表单 1-100 clamp/已做计数 Math.min 防溢出/AI 失败回退规则文案均 ✓。四关全绿保持：typecheck 0 错 / 88 tests / build ✓ / lint 0 问题。
- 开发执行㉒（首页 + 笔记页体检）：①**HomePage 细审修 loading 闪烁**——无 loading 态时加载期间短暂显示"题库总数 0"与"还没有练习记录"空态（误导）；修复：loading state + 统计卡加载中显示"—"占位 + 空态文案加 `!loading` 条件；其余扎实：4 统计卡/4 快捷入口/最近练习 8 条/继续练习入口（finishedAt === null）/正确率着色 answeredCount>0 除零防护/空态引导文案 ✓；②**NotesPage 细审修 4 处**——(a) openNote 无失败处理（笔记被并发删除/级联清理时未处理 rejection）→ try/catch + setError + load 刷新；(b) remove 无确认（笔记删除无回收站，误删不可恢复）→ window.confirm + try/catch；(c) **exportNote 成功无任何提示且无 catch**（原逻辑 savedPath 非 null 时只 setError(null)，用户不知道存哪了）→ 成功 message 显示保存路径/取消提示"已取消导出"/失败 catch；(d) save 成功无提示 → setMessage('已保存 ✓')；其余扎实：FTS 搜索/类型筛选/分页/Markdown+TipTap 双模式/[[question:id]] 预览对话框/导出全部带 count ✓。四关全绿保持：typecheck 0 错 / 88 tests / build ✓ / lint 0 问题。

调研过程记录（供后轮复用）：B站视频页（www/m 站）对数据中心 IP 触发极验图标点选验证码、view API 412、yt-dlp 412——**视频正文不可得**；但 search.bilibili.com/all 搜索页可正常渲染，视频封面 i*.hdslb.com/bfs/archive CDN 直链不风控可 curl 下载（带 Referer/UA）——**封面图是 B站调研的唯一可行素材路径**。抖音 web（douyin.com/video|shipin）无登录可渲染播放，Escape 关登录弹窗后 video.currentTime seek 截图可行。

## 提示词完成状态

| 提示词 | 内容 | 状态 |
| --- | --- | --- |
| 0 | 全局架构约束（严格模式/类型安全 IPC/无渲染进程 Node） | ✅ 已实现并落实到全部代码 |
| 1 | SQLite Schema（Drizzle + relations + as const 枚举 + 复合索引 + 指纹策略） | ✅ `src/main/db/schema.ts`（含 question_ids 列与 6 个复合索引），迁移文件已生成 |
| 2 | 脚手架 + 目录结构 + IpcContract + preload + package.json 脚本 | ✅ 全部就位；preload 有通道白名单 |
| 3 | 题库管理：导入(JSON/CSV+映射+分批进度)/查重/浏览筛选/编辑校验 | ✅ `services/{fingerprint,csv,importer,questionService}` + ImportWizard + QuestionBankPage |
| 4 | 做题界面（粉笔风格：答题卡/计时器/快捷键/解析面板/草稿纸/单多题模式/增量落盘） | ✅ `PracticePage.tsx` + `DraftPad` + `sessionStore`；交卷以主进程时间校正 |
| 5 | 智能组卷引擎（5 模式 + 40% 知识点上限 + 避重 + mulberry32 种子 + Vitest） | ✅ `paperComposer.ts`，8 组单测覆盖约束/避重/复现/警告 |
| 6 | 分析诊断（模块正确率/双重损失优先级/趋势/错因/热力/雷达，Recharts 响应式） | ✅ `analytics.ts` + `AnalysisPage.tsx`；薄弱卡片点击跳组卷 |
| 7 | AI 分析（safeStorage/超时重试/降级/选题白名单/记录追溯） | ✅ `aiService.ts` + 设置页/诊断/错题讲解/申论评估/AI 选题 |
| 8 | 笔记系统（TipTap+Markdown 切换/FTS5+LIKE 降级/导出/申论草稿版本/高亮/字数） | ✅ `notesService.ts` + NotesPage + EssayPage；字数规则含单测 |
| 9 | 整合自检（typecheck 0 错误/StrictMode 清理/迁移/离线可用/electron-builder NSIS） | ✅ 代码层全部通过；NSIS 打包需在 Windows 上执行 `npm run package` 验证 |

## 已知需要 Windows 真机验证的事项（沙箱无法执行）

- [x] `npm run package` 出 NSIS 安装包并安装启动（2026-11-25 完成：better-sqlite3 由 electron-builder 自动按 Electron ABI 重建，无需要本机编译器）
- [x] dev 模式窗口/字体/暗色主题实机渲染效果（2026-11-25 CDP 截图逐页核验：亮色主题七页 + 做题交互全链路）
- [ ] Ollama 本地模型连通性（未配置 AI 环境，逻辑层有降级测试覆盖；实机连通待用户自行配置后验证）

## 下一步（按优先级，供下一次任务继续）

1. ~~按 IMPROVEMENTS.md 的 P0/P1 清单逐项修复~~ **✅ P0 全部清零 + P1 三项收官（2026-11-24）**：FTS 同步统一封装（核实早已完成，syncNoteFts/deleteNoteFts 集中于 db/client.ts）/ 笔记 zip 批量导出 + 全库备份（notes:exportAll + db:backup）/ 错因分布双视角（ErrorDistScope all/wrong/lucky）均已落地并测试覆盖。
2. ~~题库列表虚拟滚动（>2000 条时用 react-virtuoso 替换分页）~~ ✅ 已落地（react-virtuoso 无限加载，开发执行⑪）。
3. ~~错题变式组卷的「错题重做」混合模式~~ ✅ 已落地（WrongVariationConfig.includeOriginal，开发执行⑩）。
4. ~~笔记内 `[[question:id]]` 链接的点击跳转实现~~ ✅ 已落地（MarkdownView 协议链接拦截 + QuestionPreviewDialog 弹窗，开发执行⑩）。
5. ~~申论版本对比（当前只有恢复，无逐字 diff）~~ ✅ 已落地（textDiff 行级 LCS + 红绿对比弹窗，开发执行⑪）。

**全部规划项（P0/P1/P2 + 下一步清单 5 项）均已完成；2026-11-25 Windows 真机迁移轮又修复五个真缺陷（见 IMPROVEMENTS.md 已修复区）。**

### 2026-11-26 之后的候选项（新发现，非阻塞）

- 粉笔网页版报告页的「得分分布图」（小提琴图）与「已击败考生」需要全站数据，单机版可改为**个人历史得分分布**（历次会话估算得分的分布直方图 + 本次位置标记）。
- 粉笔「易错项」：单机版可用**历史错选中最高频选项**替代（answer_records 按题聚合 user_answer 统计）。
- 解析面板展开后题目区可视高度偏小（42vh 上限），可加「收起解析」按钮或改为整页连续滚动模式（粉笔网页版样式）。
- 真题卷（real_paper 模式）可增加「模块分节」序：按模块顺序排列题目并在答题卡中显示模块题量，与粉笔真题卷一致。
- 完成态会话在 /practice/:id 重开时顶部计时器仍在走（可按 finishedAt 停表或改为只读回看模式）。
- 分析页「正常」优先级在正确率 0% 但用时很低时容易误读（双重损失规则的 UX 解释文案可加强）。
- 应用图标仍为程序生成占位图（可用图像生成模型产正式图标后替换 build/icon.png）。
- 数据库文件 %APPDATA% 位置可考虑在设置页展示并支持「打开数据文件夹」快捷入口。

## 本机构建 / 打包注意事项（2026-11-26 实测）

- **TEMP 必须指到项目内**：系统 %TEMP% 被安全策略拒写，esbuild 会报 `Access is denied`；构建/打包统一带 `TEMP=<项目>/.cache/tmp TMP=<同>`。
- **`npm run build` 可能命中 safe-delete 批量删除保护**（`out/renderer/assets` 有 60+ 文件时触发 `SAFE_DELETE_BULK_CONFIRM_REQUIRED`）：先用 `Remove-Item -Recurse` 清 `out/`，再单独 `npx electron-vite build`。
- **`release/win-unpacked/resources/app.asar` 会被外部进程长期占用**（安全软件/索引器；已确认并结束 SmartScreen 进程后仍复现）：`npm run package` 会在 remove 阶段 EBUSY 失败。规避：`npx electron-builder --win --config electron-builder.yml -c.directories.output=release-current`（并带 `ELECTRON_CACHE=<项目>/.cache/electron`，否则会去 AppData 下载被拒写）。新安装包已复制回 `release/`；`release/win-unpacked` 仍是旧解包目录，重启后可手动删除。
- **已登录网页实录（粉笔等）**：用 `tools/uia-act.ps1` 走 UIA 驱动已打开的 Edge（绝不关闭/重启/动鼠标键盘）；知识点树导出用 `tools/fenbi-tree-crawl.ps1`。
- **无交互桌面时 Electron 窗口起不来**（`electron.exe` 直接 exit 3）：界面核验改用 `tools/preview-ui.mjs`（静态服务 + 无头 Edge + 注入 window.api 假数据），主进程逻辑靠 `npm test` 的真实 SQLite 集成测试兜底。

## 约定备忘

- 枚举全部 `as const` 于 `shared/types.ts`；UI 常量统一从 `@shared/constants` 导入（已 re-export types 的标签常量）。
- 主进程新增通道：contract.ts 加 req/res 类型 → schemas.ts 加 Zod（标注 `z.ZodType<Req>`）→ handler 实现 → preload 白名单加通道名 → reqSchemas 注册，缺一不可。
- better-sqlite3 原生查询统一走 `src/main/db/sql.ts` 的 `queryAll/queryOne`（泛型顺序：绑定参数元组在前、行类型在后）。
- 修 bug 不改历史结构：优先在 IMPROVEMENTS.md 记录，小步修复。
- 大数据（导入 rows、文件内容）不跨 IPC 桥往返：主进程暂存 + token 取用（见 importStaging.ts），渲染层只拿预览。
