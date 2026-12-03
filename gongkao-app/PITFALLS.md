# 踩坑记录（PITFALLS）— 公考小究

> **这是本项目的「不要再犯」清单。** 每一条都是**真实踩过**的坑，不是假想。
> 新增条目时请按「现象 → 根因 → 正确做法 → 验证方式」四段写，并注明日期。
>
> 分三类：①环境/工具链 ②Electron/打包 ③业务逻辑与数据。
> 按「踩坑次数」排序——反复踩的排前面。

---

## 一、最贵的坑（反复踩过，务必先读）

### P1. 「写入 → 读取」序列化形态不一致 → 功能静默失效
**现象**：功能看起来正常（保存无报错），但刷新后数据全没了。无任何错误日志。
**真实案例**：申论材料高亮 —— `saveHighlights` 写的是 `{ highlights: [...] }`，
`getHighlights` 却用 `isHighlightArray(parsed)` 按**裸数组**校验，永远不匹配 → **该功能自实现起就没生效过**。
**根因**：读写两端对「存储形态」的假设不同，且 TypeScript 无法在运行时发现（都标注了同一类型）。
**正确做法**：
- 读写必须共用同一个「形态定义」，读取侧对**历史/兼容形态**做宽松兼容；
- 每个有 save/get 配对的领域都要有**往返测试**（写入 → 读回 → 逐字段比对）。
**验证方式**：`tests/roundTripAudit.test.ts`（11 用例，覆盖题目/笔记/草稿/高亮/目标/作答/专题/批次/AI 配置）。
**2026-12-03 真实案例（同一条链断了三处）**：错题训练答对后「是否移出错题本」弹窗永不出现。
① `schemas.ts` 的 `sessionStartReqSchema` 没声明 `collectionKind`，Zod 默认 strip；
② `sessionService.startSession` 确实把 `collectionKind` 写进 `paper_config`；
③ `sessionRowToDomain` 读回时只还原 `mode/seed/config`，把 `collectionKind` 丢了。
渲染层 `if (session?.paperConfig?.collectionKind !== 'wrong') return` 因此恒成立。
**教训**：契约字段（Zod）、写库、读回三处必须同时覆盖；回归测试要直接断言 `getSession()` 的返回值，
而不是只测 `startSession()` 写库成功。
**同一天的第二例**：`question:list` 的 `wrongAutoRemove` 也没在 `questionFiltersSchema` 声明，
渲染层明明传了「订正正确后自动移出」开关，Zod 照样 strip；再叠加 `wrongOnly` SQL 只看
`question_latest_outcome`、忽略 `wrong_book_overrides`，导致错题训练选「保留」后列表仍显示 0 道。
**规则**：新增任何从前端传到主进程的筛选字段，必须同时改 ① contract 类型 ② Zod schema ③ 服务端 SQL，
并补一条「parse 后字段仍在」的断言。

### P2. 「仅浏览未作答」污染所有基于「最近一次作答」的统计
**现象**：用户**重看一遍错题**（只浏览不重答），该题就从错题池消失；模块正确率、薄弱诊断随之失真。
**根因**：`answer_records` 里「切题落盘」会写入一条 `is_correct = NULL` 的浏览记录，
而错题池用 `ROW_NUMBER() ... ORDER BY answered_at DESC` 取「最近一次」——
取到的是这条浏览记录，`is_correct = 0` 不成立，题就"消失"了。
**正确做法**：
- 全局统一「已作答」口径 = `ATTEMPTED_SQL`（`is_correct IS NOT NULL OR 主观题答案非空`）；
- 所以「最近一次作答」的查询都必须先按该口径过滤，再取最新；
- 现在统一走 `question_latest_outcome` 物化表（该表**只回填已作答记录**）。
**验证方式**：`tests/latestOutcome.test.ts` 的「仅浏览未作答不得顶掉真错题状态」。

### P3. 改了源码 `build` 了但忘了 `package` → 安装包里是旧界面
**现象**：源码已改、`npm run build` 成功、`verify:ui` 全过，但装出来的应用功能还是旧的。
**真实案例**：图标接入后重新 build 了，`release-v5` 里的 renderer 仍是上一版的 `index-BdAOLH6E.js`。
**根因**：`build`（生成 out/）与 `package`（把 out/ 装进 asar）是两步，容易只做第一步。
**正确做法**：每次改完源码 → `build` → `package` → **跑 `npm run verify:package`**，
它会比对 asar 里的 `index-*.js` 文件名与 `out/renderer/assets` 是否一致，不一致直接 FAIL。
**验证方式**：`tools/verify-package.mjs` 第 9 项。

### P4. `ELECTRON_RUN_AS_NODE=1` 让 Electron 跑成纯 Node（误判为代码 bug）
**现象**：启动打包后的 exe 或 `electron .` 立刻崩溃：
`TypeError: Cannot read properties of undefined (reading 'setName')`，指向 `electron.app.setName(...)`。
**根因**：当前环境（DeepSeek Harness 自身需要）带有 `ELECTRON_RUN_AS_NODE=1`，会**继承给子进程**，
Electron 于是以「纯 Node 模式」运行 `require('electron')` 返回空对象，`app` 为 undefined。
**错误归因（我当时的误判）**：一度以为是 electron-vite 打包配置坏了 / electron 模块没被正确外部化。
**正确做法**：启动任何 Electron 进程前先清掉：
```powershell
Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
# 或
cmd /c "set ELECTRON_RUN_AS_NODE=&& <你的命令>"
```
**识别技巧**：报错堆栈末尾显示 `Node.js v20.18.3`（而非 Electron）＝几乎一定是这个原因。


### P5. 空数据库仍无条件导出 → 删除 sessions/*.json、空 manifest 覆盖真源
**现象**：manifest 损坏/半同步/导入失败后启动，1.5 秒后 user-data 被清空，旧会话文件全部消失。
**根因**：`ensureUserDataReady()` 吞掉导入异常返回 none，`register.ts` 仍无条件 `exportAllUserData()`；
空库导出时 `knownFiles` 为空，`exportSessions()` 会删除 sessions 下所有旧 JSON。
**正确做法**：
- 启动导入失败/版本冲突必须返回 failed/conflict，并跳过后台导出；
- 导出前检查「DB 为空但 manifest 有数据」，拒绝覆盖；
- 导出写 staging 目录，校验通过后目录级切换，并保留上一版 `user-data.backup-*`。
**验证方式**：`tests/userDataSafety.test.ts`；隔离损坏 manifest 启动后旧会话文件保持 7 个。

### P6. 关闭只导出 SQLite，不等渲染层 2–3 秒防抖 → 最后一段笔记/草稿丢失
**现象**：输入笔记/申论草稿后马上点 X，保存弹窗成功，但最后几秒内容不在 SQLite/JSON 中。
**根因**：主进程 close 事件直接同步导出，没有通知渲染层 flush；窗口最小化不保证 textarea blur/卸载。
**正确做法**：关闭前执行 `window.__gongkaoFlushAll()`，渲染层注册笔记/申论/草稿纸 flush；
超时才继续导出，并在失败对话框提供重试/强制退出。
**验证方式**：关闭隔离实例时注入 flush 回调，日志确认它先于 `exportAllUserData` 执行。

### P7. 延期判分只把答案存在 React 内存，切题即丢
**现象**：真题卷多选/填空/申论修改后直接翻题或交卷，成绩按旧答案判分。
**根因**：`setCurrentIndex()` 固定发送 `userAnswer:null`，只有 `submitCurrent()` 才发送真实答案。
**正确做法**：deferred 且未交卷时，切题/交卷前发送修改后的答案和 `deferGrading`；
主进程以 `grading_mode` 为权威，不依赖渲染层传参。
**验证方式**：`tests/renderer/sessionStore.test.ts` 的 deferred 切题落库用例。

### P8. 64KiB 按 UTF-16 code unit 切分 → emoji 代理对变成两个 U+FFFD
**现象**：导出的笔记/题干在 65536 边界上的 emoji 或 CJK 扩展字被静默替换，manifest 仍校验通过。
**根因**：`writeSync(text.slice(...), 'utf8')` 切开代理对，Node 对孤立代理编码为替换字符。
**正确做法**：先把 JSON 编成 UTF-8 Buffer，再按字节分片；会话文件逐题流式写。
**验证方式**：`tests/userDataSafety.test.ts` 的 65535 个 a + 😀 往返。

### P9. ⭐打包/端到端测试产物无限堆在 `.cache`（曾堆到 27GB）
**现象**：`.cache/package-out-final*`、`inspect-*`、`live-verify`、旧 release 副本越积越多，一个 `package-out-*` 约 1.8GB，`live-verify` 约 0.9GB。
**根因**：反复手动执行 `electron-builder -c.directories.output=.cache/package-out-xxx` 绕锁；`verify:live` 每轮新建约 840MB 的测试 SQLite 且不清理。
**正确做法**：
1. 正式打包只输出到 `release/`；不要再用 `.cache/package-out-*`。
2. `npm run package` 会在打包前后自动执行 `node scripts/clean-cache.mjs --package-cache`。
3. `verify:live` 默认在结束后删除 `.cache/live-verify`；`verify-recovery` 开始前也会清空 `.cache/recovery-verify`，排障时加 `--keep` 保留。
4. 定期 `npm run cache:clean` 查看可释放空间，`npm run cache:clean:apply` 清理；`db-archive` 默认保留（`--deep` 才删），爬虫队列与 electron/npm 工具链缓存始终保留。
**验证方式**：清理后 `.cache` 从 27GB 降到约 1.5GB；`npm run cache:clean` 可重复执行不报错。
**2026-12-03 复发记录（脚本空操作）**：`clean-cache.mjs` 虽然存在，但正则只写了 `^manual-run(?:-|$)`、`^smoke(?:-|$)`、`^audit-live`，真实目录却是 `manual-run2`、`smoke3`、`audit-fixed`、`eb-cache3`、`electron-cache`、`pdf-userdata-7`、`app-builder.exe.orig`，加上脚本只处理目录不处理根目录 100+ 个 `.log/.cjs/.mjs`，结果报告「0 项可释放」。
**修复**：规则抽到 `scripts/cache-rules.mjs` 并由 `tests/cleanCache.test.ts` 把真实出现过的 40+ 个目录名钉死；匹配用前缀 + 可选数字后缀；根目录临时脚本/日志也纳入；未知的大目录只报告不误删。**教训**：清理脚本必须有单测，且测试用例要来自真实目录名，不能只测自己写的正则。

### P10. catalog.json 的文件字段指向不存在的文件 → 可用性永远为 false
**现象**：源题库 9,126 套卷的 `pdfFile` 全指向已被删除的 `.pdf`；`pdfAvailable` 永远 false，
界面却仍显示「原卷 PDF」按钮，点开必然报错；`verify:source` 也无法区分「本来没有 PDF」和「PDF 丢了」。
**根因**：`pdfFile` 同时被当成源 JSON 的基名（`pdfFile.replace('.pdf', '.json')`），所以不能简单删除；
但删除 PDF 后没有同步 catalog，留下悬空路径。
**正确做法**：
- catalog 用 `jsonFile` 明确描述源 JSON（真实存在）；`pdfFile` 改为**可选**，只有 PDF 真实存在时才保留；
- 运行时兼容旧 catalog（`jsonFile ?? pdfFile.replace(...)`），但 `pdfAvailable` 必须基于磁盘/内容包实际检查；
- `npm run catalog:sync:apply` 幂等同步字段；`npm run verify:source` 对悬空 `pdfFile` 直接 FAIL；
- 应用只在 `paper:detail` 返回 `pdfAvailable=true` 时显示「原卷 PDF」。
**验证方式**：`npm run verify:source` 输出「PDF 字段无悬空路径」；`tests/sourceLibrary.test.ts` 断言无 PDF 时 `pdfAvailable=false` 且导入后 `papers.pdf_file IS NULL`。

### P11. 运行期 DDL 与 schema.ts 双轨漂移；drizzle 迁移目录成了死代码
**现象**：`schema.ts` 有 `questions_external_id_uq` / `questions_has_images_idx` / `questions_region_idx`，
`BOOTSTRAP_DDL` 没有；`data_meta` 与 `wrong_book_overrides` 只在 DDL、schema.ts 没导出；
`src/main/db/migrations/` 仍在仓库里，但运行期从不读取，内容还停留在十几版之前。
**根因**：运行期真源是 `BOOTSTRAP_DDL + migrateColumns + migrateSchema`，而 schema.ts 只服务类型安全查询；
两套定义靠人肉同步，没有任何门禁。
**正确做法**：
- schema.ts 补齐 `dataMeta` / `wrongBookOverrides` 与缺失索引；
- 删除 stale 的 `src/main/db/migrations/`、`drizzle.config.ts` 与 `db:generate` / `db:migrate`，避免误以为迁移目录会生效；
- 新增 `tests/schemaDrift.test.ts`：在真实 SQLite 上枚举 `sqlite_master`，要求 DDL 表与 schema 导出一一对应；
- **不要把新增列索引写进 BOOTSTRAP_DDL 顶部**：老库先执行 DDL、后执行 `migrateColumns`，
  在缺列的老表上建索引会直接让迁移失败（本次曾把 v3→最新迁移测试打挂）。新列索引必须放在对应版本迁移里。
**验证方式**：`tests/schemaDrift.test.ts` + `tests/migration.test.ts` + `tests/dbRestore.test.ts` 全过。

### P12. 未使用依赖拖累打包；但「零引用」要扫全仓（含 tools）
**现象**：`sharp` / `pdfkit` / `turndown` / `marked` 在 src/shared/scripts 零引用，却留在 dependencies：
- asar 里多出 sharp 的 18MB `libvips-42.dll`，且 `asarUnpack` 只列了 better-sqlite3；
- `npmRebuild: true` 会尝试用 node-gyp 为 Electron ABI 重建 sharp，在没装 MSVC 的机器上打包失败。
**但**：`tools/fenbi-answers-pdf.mjs` / `tools/fenbi-pdfkit-render.mjs` 通过 `requireApp` 使用 `pdfkit` + `sharp` 导出试卷 PDF——它们不是「全仓零引用」，不能直接删。
**正确做法**：
- `turndown` / `marked` 全仓确认零引用 → 连同 `@types/turndown` 删除；
- `sharp` / `pdfkit` 从 dependencies 移到 **devDependencies**：不随安装包分发、不参与 Electron 重建，但 tools 仍可导出 PDF；
- PDF 工具对 `sharp` 做可选加载：缺失/平台二进制不完整时退回原图（不缩放），导出流程不崩；
- 以后若要引入原生依赖到运行时，必须同时配置 `asarUnpack` 并确认有 Electron 预编译包。
**验证结果**：移除/降级后 asar 90.8MB → 75.0MB，安装包 571.9MB → 563.8MB；`verify:package` 12/12、`verify:packaged-main` 21/21。

---

## 二、环境与工具链

### E1. PowerShell 文本管道会破坏 UTF-8 中文源文件
**现象**：用 `Get-Content` + `Set-Content`（或 `-replace` 后写回）修改含中文的文件后，
文件里中文全变成 `鍏冪礌` 这类乱码，且**文件结构也可能损坏**。
**根因**：Windows PowerShell 5.1 的 `Get-Content`/`Set-Content` 默认用系统 ANSI（GBK）编解码。
**正确做法**：
- **禁止**用 PowerShell 文本管道修改含中文的源码文件；
- 一律用 `read` / `edit` / `write` 工具（按 UTF-8 安全读写）；
- 若已损坏：`git checkout -- <file>` 恢复，再用 edit 工具重新应用改动。
**代价**：曾把 `tools/preview-ui.mjs` 整份中文注释+字符串写坏，只能从 git 恢复并重做改动。

### E2. PowerShell 控制台显示中文乱码 ≠ 文件坏了
**现象**：`Get-Content package.json` 输出中文乱码，容易误判文件已损坏。
**根因**：控制台代码页（chcp 936/65001）与文件编码不一致，只是**显示**问题。
**正确做法**：用 `read` 工具读文件确认真实内容，不要凭控制台输出判断文件是否损坏。

### E3. 打包参数被 PowerShell 解析错
**现象**：`npx electron-builder --win -c.directories.output=release-v4` 报
`ENOENT ... '.directories.output=release-v4'`（它把这个字符串当配置文件路径了）。
**根因**：PowerShell 把 `-c.directories.output=xxx` 拆成 `-c` + 一段路径。
**正确做法**：**整体加引号**：`'-c.directories.output=release-v4'`。

### E4. 打包缓存/临时目录必须指向项目内
**现象**：打包时报 `Access is denied`（esbuild / Electron 下载失败）。
**根因**：系统 `%TEMP%` 与 AppData 下载路径被安全策略限制写入。
**正确做法**：打包前显式设置：
```powershell
$env:TEMP="$PWD\.cache\tmp"; $env:TMP=$env:TEMP
$env:ELECTRON_CACHE="$PWD\.cache\electron"
$env:ELECTRON_BUILDER_CACHE="$PWD\.cache\electron-builder"
```

### E5. `release/win-unpacked/resources/app.asar` 会被外部进程长期占用
**现象**：`npm run package` 在删除阶段 EBUSY 失败；`Remove-Item -Recurse` 报「文件 app.asar 正由另一进程使用」；
**重命名目录也不行**；`MoveFileEx(..., MOVEFILE_DELAY_UNTIL_REBOOT)` 也失败。
**根因**：`smartscreen` / Defender 实时扫描持有文件句柄，普通权限无法释放（该进程可由用户停止，但句柄未必随之释放）。
**正确做法**：
- **不要每次打包新建 `release-v2/v3/...` 目录**（曾累计 3.5GB，且新目录的 asar 也会陆续被锁，删都删不掉）；
- 配置里把 `directories.output` 固定为 **`release`**，每次覆盖同一个目录；
- 若覆盖失败：①先 `Stop-Process -Name smartscreen,公考小究`；②仍失败时打包到临时 `dist`，只把 `setup.exe`
  复制进 `release`（覆盖安装包不受已解包目录锁定影响）；
- 已产生的残留目录：重启电脑后执行 `CLEANUP-RELEASES.md` 里的脚本清理（重启是唯一可靠解法）。
**教训**：**打包目录只留一个**。多目录隔离看似能绕开占用，实际会让磁盘堆积一堆永远删不掉的 77MB asar。

### E6. 模板字符串里写 `\n` 会破坏内层 JS 字符串字面量
**现象**：核验脚本注入的 mock 在浏览器端报 `SyntaxError: Invalid or unexpected token`。
**根因**：mock 本身是一段模板字符串，里面写 `'立意 8/10\n结构 7/10'` 时，
`\n` 被**外层模板字符串**先求值成真实换行，导致内层字符串字面量断行。
**正确做法**：要么用双反斜杠 `\\n`，要么干脆避免在 mock 里写转义序列。
**衍生教训**：这个 SyntaxError 混在输出末尾被忽略了好几轮，让「无 page errors」检查长期失效。
**规则**：**核验脚本的错误输出必须当作失败处理**，不能只看它有没有产出截图。

> **2026-11-27 复发记录**：`preview-ui.mjs` 的 AI mock 文本（AI 诊断/错题讲解/历史记录）仍有 4 处
> `\n`，同时 preview 只打印 page errors 却 exit 0，导致 `verify:ui` 的 E1「无 pageerror」被污染。
> 修复：① 用一个**字符状态机**把「内层字符串里的真实换行」改写为 `\\n`（不能无脑全局替换，
> 代码换行必须保留）；② `preview-ui.mjs` 结束时若有 pageerror 直接 `process.exit(1)`；
> ③ `verify-behaviors` 也以 pageerror 作为失败。建议未来给 MOCK 加一条「求值后再 `new Function`
> 编译」的自检（当前修复脚本已做）。

### E7. `addInitScript` 传字符串 = 函数体，不是表达式
**现象**：把 `(() => {...})()` 形式的 mock 传给 `page.addInitScript(str)` 后，`window.api` 不存在。
**正确做法**：确认 mock 是**可执行语句**（IIFE 可以），或改用 `page.addInitScript({ content })` / 函数形式。

### E8. 核验脚本不要依赖某个会话里的绝对路径
**现象**：`tools/preview-ui.mjs` 曾 `require('C:/Users/lmh12/.dsh/our-free-model/.../playwright')`，
换会话 / 换机器 / 清理缓存后脚本直接崩。
**正确做法**：把 `playwright-core` 装进项目 `devDependencies`，tools 脚本用
`createRequire(join(APP_ROOT, 'package.json'))` 加载；不依赖 harness 内部路径，也不往系统全局装。

### E9. 含中文路径的 `.ps1` 脚本会因无 BOM 被 PowerShell 5.1 按 ANSI 读坏
**现象**：`Start-Process -FilePath 'C:\...\公考小究\...\electron.exe'` 报「系统找不到指定的文件」，
但路径明明存在。
**根因**：`.ps1` 文件以 UTF-8 无 BOM 保存时，Windows PowerShell 5.1 按系统 ANSI(GBK) 解码，
脚本里的中文路径变成乱码。
**正确做法**：
- 优先用 **Node 启动器**（UTF-8 无编码问题）；
- 或在 `.ps1` 内使用相对路径（`$PSScriptRoot`）避免中文字面量；
- 或写 `.ps1` 时加 UTF-8 BOM；不要用 PowerShell 文本管道改写含中文的脚本（见 E1）。

### E10. ⭐NSIS 安装包从「父目录含中文」的路径启动会直接退出（exit 2）
**现象**：双击 `...\Desktop\公考小究\gongkao-app\release\公考小究-0.2.0-x64-setup.exe`，
无任何窗口、无日志，进程立即以 **exit 2** 退出；换成
`C:\Users\lmh12\gongkao-test\公考小究-...setup.exe`（父目录纯英文）则**正常安装**。
**根因**：本机环境下 NSIS/7z SFX 安装器不支持从非 ASCII 父目录启动（与文件名是否中文无关；
`C:\Users\lmh12\Desktop\公考小究\gongkao-setup.exe` 仍失败，`C:\Users\lmh12\gongkao-test\公考小究-...exe` 正常）。
**正确做法**：
- 交付目录里放 `install-from-ascii-path.cmd`：把 setup 复制到 `%USERPROFILE%\gongkao-xiaojiu-setup.exe`
  再启动；`release/安装说明.txt` 写明这一限制；
- 自动化安装/验证时，先把安装包复制到纯英文路径再执行；
- 不要误判为「安装包坏了」——用 7-Zip 能正常列出归档，win-unpacked 也能正常运行。

---

## 三、Electron / 打包 / 图标

### C1. Windows 图标只接受 png/ico，不接受 svg
**正确做法**：用 `npm run icon:build`（`tools/svg-to-icon.mjs`）把 `build/icon-source.svg`
渲染成 `build/icon.png`(512) + 各小尺寸；**electron-builder 的 `win.icon` 指向 png**。

### C2. SVG 生成小尺寸图标不能改宽高
**现象**：把 SVG 的 `width/height` 从 512 改成 64 后截图，得到的是一块被裁掉的圆角（只剩一个角）。
**根因**：改 `width/height` 只改视口大小，`viewBox` 内部坐标不缩放 → 内容溢出被裁剪。
**正确做法**：保持 512 画布，用 CSS `transform: scale(size/512)` + `transform-origin: top left` 缩放整页再截图。

### C3. 打包后的 exe 会把命令行未知参数当「坏选项」；标准 Chromium 开关是例外
**现象**：`公考小究.exe --remote-debugging-port=9333` → `bad option: --remote-debugging-port=9333`。
**正确做法**：调试端口用**环境变量开关**（主进程内置）：
```powershell
$env:GONGKAO_DEBUG_PORT="9333"
& "release\win-unpacked\公考小究.exe"
```
（`app.commandLine.appendSwitch` 必须在 `app.whenReady()` 之前调用才生效。）

**2026-11-27 补充（重要）**：实测打包 exe **接受**标准 Chromium 开关：
`--no-sandbox` / `--disable-gpu` / `--disable-breakpad` 均可用（`--remote-debugging-port` 仍被拒绝）。
因此安装器的桌面/开始菜单快捷方式通过 `build/installer.nsh` 附加了这三个开关；
直接双击 exe 在受控环境下可能因沙箱初始化失败而闪退，快捷方式不受影响。

### C4. 主进程顶层访问 `electron.app` 前必须确认不是 Node 模式
见 P4。另外：`app.setName` / `app.getPath` 这类调用放在模块顶层，
一旦环境异常就会让整个应用在 `require` 阶段崩溃，且**没有任何窗口提示**。

### C5. ⭐「本机无法启动 Electron」的旧结论是错的：真正门槛是 TEMP 不可写 + 沙箱被拦
**现象**：Electron 启动即退出，退出码 `0x80000003`（STATUS_BREAKPOINT），连
`electron.exe --version` 也失败；stderr 只有 `crashpad_client_win.cc(868)] not connected`。
最小 Electron 示例程序同样失败 → **与业务代码无关**。

**根因（两个叠加）**：
1. 当前受控会话的系统 `%TEMP%` 不可写（与 PITFALLS E4 同源），Chromium 的 crashpad 初始化失败后
   进程直接 breakpoint 退出；
2. Chromium 进程沙箱初始化也被环境拦截，需要 `--no-sandbox`。

**正确做法（实测可开窗口 + CDP）**：
```powershell
$env:TEMP = "C:\...\gongkao-app\.cache\tmp"; $env:TMP = $env:TEMP
$env:GONGKAO_DEBUG_PORT = "9333"
$env:GONGKAO_DB_PATH   = "C:\...\gongkao-app\.cache\live-verify\live.db"
& ".\node_modules\electron\dist\electron.exe" "." `
    --no-sandbox --disable-gpu --disable-breakpad --no-crashpad `
    --user-data-dir="C:\...\gongkao-app\.cache\live-verify\userdata"
# 然后 http://127.0.0.1:9333/json/list 可访问，Playwright connectOverCDP 可直接点击真实界面
```
- 本项目是**个人离线应用**，已按用户要求在主进程 `app.commandLine.appendSwitch('no-sandbox')`
  并保持 `webPreferences.sandbox: false`；安全边界由 contextIsolation + preload 窄接口 + 导航拦截保证。
- `--disable-breakpad --no-crashpad` 用于规避本环境 crashpad 不可用；普通用户桌面双击不需要这些参数。
- **启动后一定要真正去点**：`node tools/verify-live-app.mjs`（真实 Electron + 真实 SQLite + CDP 点击全链路）。

**教训**：上一轮把「环境导致的启动失败」误判为「本机永远无法开窗口」，从而长期放弃最有效的验证手段。
遇到 GUI 起不来时，先**用最小 Electron 示例 + `--version` 二分**，再检查 TEMP / 沙箱 / crashpad，
不要直接归因于业务代码。

> 历史补充（仍有效）：若环境带 `ELECTRON_RUN_AS_NODE=1`，Electron 会跑成纯 Node，
> 表现为 `app` undefined。启动前清除该变量。

---

## 四、业务逻辑与数据

### B1. 题组材料与高亮的作用域必须是「题组」而不是「题目」
**现象**：资料分析题组里第 1 题划的材料高亮，切到第 2 题就看不见；删组内一题会连带删掉高亮。
**根因**：材料是**题组共享**的，但高亮原本按 `questionId` 存。
**正确做法**：有 `groupId` 时高亮键用 `essay:highlights:group:{gid}`，无题组才退回 `questionId`；
删题时只有「组内最后一题被删」才清 group 键。**且清理必须在删题之前执行**（否则查不到 group 归属）。

### B2. 编辑题组中一题的材料必须同步到全组
**现象**：改题组里某一题的材料后，同组其他题仍显示旧材料，用户看到被割裂的题组。
**根因**：`questions.material` 每题存一份（冗余），没有同步逻辑。
**正确做法**：`saveQuestion` 中若 `groupId` 非空且材料**确实变化**，调用 `syncGroupMaterial` 广播到同组；
材料未变时不写（避免写放大）。

### B3. 路由不在 Layout 内就不会执行 Layout 的副作用
**现象**：深链/刷新直接进做题页时，「多题/材料分屏」完全不生效；从应用内点进去却正常。
**根因**：`/practice/:sessionId` 是 `Layout` 之外的全屏路由（刻意如此），
而 `settingsStore.load()` 只写在 `Layout` 的 `useEffect` 里 → 深链进入时 `viewMode` 永远是默认 `single`。
**正确做法**：任何「Layout 之外」的路由都要自己确保所需 store 已加载（检查 `loaded` 后主动 `load()`）。
**为什么久未发现**：静态截图脚本按顺序先访问了其它页面，settings 早已加载，掩盖了问题。
→ **教训：验证要「单独深链」进每个页面，不要总从首页点进去。**

### B4. 后端实现了但界面没入口 = 功能白做
**真实案例**：`ai:diagnose` / `ai:explainQuestion` / `ai:analysisHistory` 三个 AI 能力后端完整、
渲染层从未调用；分析页只有一句「去设置配置」的静态文案。此前还有一个「申论页孤岛路由」。
**正确做法**：定期跑孤立通道排查（比对 `contract.ts` 的通道 vs 渲染层实际 `invoke`），
对每个「已实现但无入口」的能力补 UI，或明确删除。

### B5. 组卷/统计口径必须「看到几道就练几道」
**现象**：错题本显示 N 道，点「开始练习」却练了 M 道（M ≠ N）。
**根因**：统计与开练各写一份 SQL，口径漂移。
**正确做法**：共用同一个 `knowledgeWhereSql(kind, alias, filter)`，参数（时间筛选/订正开关）一并透传。
**验证**：`tests/knowledgeFilter.test.ts`。

### B6. 性能阈值定太紧会产生假失败
**现象**：同一份代码 `moduleSummary` 实测 73ms~210ms 波动，200ms 阈值偶尔变红。
**正确做法**：性能断言只防**数量级劣化**，用宽阈值（当前统一 `PERF_BUDGET_MS = 600`），
并配 EXPLAIN QUERY PLAN 做确定性断言（防索引丢失），两者互补。

### B7. ⭐页面崩溃会把整个界面（含侧边栏）换成错误页，用户被困死
**现象**：点开「专题练习」后整个界面变成「页面出错了」，**连左侧导航都没了**，
用户无法切到别的页面，只能点「重新加载应用」或重启。
**根因**：
1. `DrillsPage` 的 `load()` 没有 try/catch，`setDrills(res.drills)` 在 IPC 返回异常结构时
   把 `undefined` 塞进 state → 渲染时 `drills.map(...)` 抛错；
2. 当时**只有根级 ErrorBoundary**（挂在 main.tsx 最外层），它一捕获就替换整个 `<div class="h-screen">`
   → 侧边栏一起消失。
**正确做法（两层都要）**：
1. **所有 `setState(data.xxx)` 都要防御**：`Array.isArray(res?.drills) ? res.drills : []`，
   并用 try/catch 把错误落到页面内的 error 提示；
2. **错误边界要分两级**：根级（全屏兜底，防白屏）+ **页面级**（`App.tsx` 里包住 `<Outlet />`，
   `compact` 模式）——单页崩溃只替换内容区，**保留侧边栏**，用户能导航离开。
**验证**：`verify:ui` 的 K1「专题页正常渲染（不崩、侧边栏在）」+ H1「10 个导航按钮逐一可点」。

### B8. 侧边栏导航要用 href 精确匹配，别用文字包含
**现象**：`verify:ui` 用 `a:has-text("分析诊断")` 定位失败，报「无链接」。
**根因**：侧边栏高度有限，靠后的导航项在可视区外；且 `has-text` 对滚动容器内的元素不稳定。
**正确做法**：用 `aside a[href="#/analysis"]` 精确匹配，并用 `page.evaluate(el => el.click())`
直接触发点击（不依赖可见性/滚动位置）。同时断言路由 hash 与页面非空。

### B9. hash 路由切换不会真正重载文档，检查会读到上一页状态
**现象**：`verify:ui` 里 `goto('#/practice/s9')` 后读到的还是上一页内容；申论页偶发「材料区=false」。
**根因**：`#/xxx` 只是 hash 变化，不会触发文档重新加载；`networkidle` 立即返回。
**正确做法**：核验脚本里先回 `index.html`（无 hash）再 goto 目标 hash，强制一次干净挂载；
**并且**用 `waitForSelector(目标元素)` 等真实渲染，而不是只 `waitForTimeout`。

### B10. 断言依赖异步 store 时，固定 sleep 一定会偶发失败
**现象**：`verify:ui` 的 A1（材料分屏）时好时坏；有时 D1（考点目录扫描按钮）也 missing。
**根因**：这些界面依赖 `settingsStore.load()` / 页面数据聚合等**异步流程**，
首次进入（全新浏览器上下文）时最慢；`waitForTimeout(2200)` 在负载波动时不够。
**正确做法**：
- 一律 `waitForSelector('目标元素', { timeout: 10000 })`，**等元素出现**而不是等时间；
- 关键断言再加**一次重试**（若首次未出现，重新进入页面再等一轮）；
- 这样连跑两次都稳定 16/16（已实测）。

---

## 五、真实题库 / 内容包 / 恢复（2026-11-27）

### C1. UIA 报告页拿不到图片，缺图的题不能入库
**现象**：粉笔报告页的题干/选项/答案/解析文本很完整，但资料分析图表、图形推理图、图片选项
只留下 `￼` 占位符；若直接打包，用户会看到无法作答的残题。
**正确做法**：`tools/fenbi-report-to-json.mjs` 对题干/选项中的占位符、纯图片选项、资料分析整类
直接跳过并输出原因；不要用 AI 或文字猜图。**答案是页面「正确答案」上一行，且必须与解析结尾
「故正确答案为X」交叉校验；不一致就丢弃。**

### C2. source 必须是「试卷名」，不能带「第N题」
**现象**：把来源整行写进 `source` 后，历年试卷页把每道题都当成一张独立单题卷（100 题 = 100 套）。
**正确做法**：解析时去掉末尾 `第\d+题`，同一份卷子的题目共享 source；年份单独提取。
**回归**：`verify-content-pack` 断言题干唯一；真实包 100 题全部唯一，避免 manifest 题量 > 实际入库量。

### C3. better-sqlite3 同步导入会饿死取消 IPC
**现象**：内容包导入循环不 await，主进程连续跑完所有分片；用户点「取消」的 IPC 只能排到导入结束后，
取消按钮形同虚设。
**正确做法**：分片之间 `await new Promise(setImmediate)`，再检查 `cancelRequested`；进度事件也会随让出
事件循环真正渲染。`verify-recovery` 用 6 万题测试包真实点击取消验证。

### C4. 首启内容包 / 恢复路径必须保护用户数据
- 内容包导入固定 `skip`；恢复健康库时 skip，不覆盖用户新题。
- 损坏库恢复前先 `closeDb` + 改名隔离（`db`/`-wal`/`-shm` 全部改名，绝不删除），失败回滚原文件名。
- 取消发生在隔离之后时，旧库隔离文件仍保留，已完成分片保留；重新检测会自动补齐。
- 内容包只恢复题库，UI 必须明确告知作答/笔记/目标不在包内。

### C5. 登录态浏览器数据：只用用户已开的同一个 Edge 窗口
**本轮教训**：为读取报告 API 曾新开 Edge 窗口/用无登录 headless 实例，用户明确要求「直接用已经打开的直接用我打开的，不要自己单独打开一个浏览器」。
**正确做法**：使用 `tools/uia-window.ps1`（按窗口标题匹配，只读文本/点击）操作**用户已经打开的窗口**；
不要关闭/重启/新开 Edge，不要复制用户浏览器配置或读取 Cookie。用完把自己临时打开的窗口关掉（本次已关）。

### C6. 题库落地位置是 `gongkao-app/历年试卷/题库/`，不在 content-sources 下
**现象**：第一版把 765 套卷放在 `content-sources/fenbi/papers/题库/`，用户指出应在应用目录下。
**正确做法**：唯一位置为 `gongkao-app/历年试卷/题库/`（`国考/<卷别>/<年份>`、`省考/<省份>/<年份>`、`市考/<地方>/<年份>`、
`选调/<年份>`、`政法干警/<年份>`）。所有脚本根路径统一指向 `join(REPO, 'gongkao-app', '题库')`；
`catalog.json` 的 `folder` 是相对该根的路径。打包只含 `out/**` + `历年试卷/题库/.build/发布包/fenbi-real-papers`（安装包内为 `resources/content-packs`），
所以这 775MB 源数据不会进安装包；目录未纳入 git（775MB），`git add .` 前需留意。
**2026-11-27 追加**：`content-sources/` 已整体并入题库并删除，国考原卷 PDF、raw、assets、DTO
全部收进 `历年试卷/题库/.build/`；项目里除了题库（含 `历年试卷/题库/.build/发布包/`）不再有第二份粉笔题目。

### C7. 国考行测不是一套卷：2015 起分副省级/地市级，2022 起加行政执法
**现象**：粉笔地区目录里同一年有多条「YYYY 国考 行测」「行测 2」「行政执法卷」；旧整理只按年份建目录，
文件全堆在 `国考/2026/`，展示名还是「行测」「行测 2」，根本看不出哪套是副省级、哪套是行政执法。
**正确做法**：卷别只从每套卷 JSON 的 `info.name` 读取，不要按接口顺序猜：
- `国考/副省级/<年份>/`（2015 年粉笔原名「省部级」，属同一类卷，展示名保留「省部级」）；
- `国考/地市级/<年份>/`；
- `国考/行政执法/<年份>/`（2022 起）；
- `国考/未分卷/<年份>/`（2008–2014 国考行测未分卷）。
工具：`tools/fenbi-split-national-variants.mjs`（可重复执行）。同名规则统一在
`tools/fenbi-paper-naming.mjs`，抓取目录与整理脚本共用。

### C8. 省考同地区同年多套卷，禁止用「… 2」编号
**现象**：A/B/C 类、甲/乙级、上/下半年、县级/乡镇、421联考、选调、法检、公检法、单考区等，
旧清洗只保留白名单关键词，其余退化成「2019 重庆 省考 2」「2019 重庆 省考 3」，用户无法分辨。
**正确做法**：括号内有效内容优先（去掉网友回忆版/精选/节选），多省联考记「联考」并保留场次；
无括号才用标题关键词；选调/政法干警补真实省份。生成前做全库重名校验，有重名直接中止而不是加序号。
工具：`tools/fenbi-clarify-paper-names.mjs`。旧 `fenbi-normalize-regional-catalog.mjs` 已停用（需 `--force` 才执行）。

### C9. 联考/选调卷挂在多个省份标签下，按标签核对必须补链接
**现象**：粉笔同一套联考卷会同时出现在十几个省份标签下（如 2013 年 413 联考的 paperId=441 出现在
安徽/福建/广西/…/西藏/政法干警 共 17 个标签）。全局按 paperId 去重只存一份后，
`省考/西藏` 只有 1 套，而粉笔西藏标签显示 5 套——看起来像「没下载全」。
**正确做法**：以粉笔 36 个真实标签逐页（pageInfo.totalPage）核对；去重后 765 套是唯一内容，
缺失必须为 0；共享卷用**硬链接**补进每个标签目录（同一份数据、不额外占盘），
使每个标签目录的份数与该标签条目数一致。工具：
`tools/fenbi-mirror-shared-papers.mjs`（补链接，可重复执行）、
`tools/fenbi-audit-library.mjs`（生成 `历年试卷/题库/完整性核对.md`，任一份数不一致即退出非 0）。

### C10. 粉笔答案下标是 0 基；判断题可能没有选项字母
**现象**：`correctAnswer.choice` 是 `"0"` 表示 A、`"3"` 表示 D，不是 1 基；直接当字母会整体偏移。
另有 4 道判断题（type=12）粉笔不返回 choice，但解析首句明确写「该说法错误」。
**正确做法**：`String.fromCharCode(65 + Number(choice))`；多选按逗号拆分。没有 choice 时先取
`correctAnswer.answer`（HTML 文本，如 `<p>错误</p>`），再退到解析原文的「说法正确/错误」，不臆测。
镜像脚本：`tools/fenbi-answers-mirror.mjs`（把题库原始 JSON 按相同结构镜像到 `历年试卷/题库答案及解析/`，不做格式转换）；它同时验证 88,918 个卷面题位的答案与解析覆盖率。

---

## 六、打包缓存与验证环境（2026-11-27）

### G1. 系统 electron-builder 缓存不可写时，全部用项目内缓存
**现象**：`%LOCALAPPDATA%\electron-builder\Cache` 的 `winCodeSign/nsis` 创建目录被拒（Access denied），
系统 TEMP 也有写保护；打包失败看起来像代码问题，实际是环境。
**正确做法**：
```powershell
$env:ELECTRON_CACHE="$PWD\.cache\electron-cache"
$env:ELECTRON_BUILDER_CACHE="$PWD\.cache\electron-builder"  # 内含完整 winCodeSign-2.6.0 + nsis
$env:TEMP="$PWD\.cache\tmp"; $env:TMP=$env:TEMP
npm run package
```
不要为了绕过而手动设置 `win.signAndEditExecutable=false`：那会保留 Electron 默认 exe 图标/版本。
若 `winCodeSign` 解压卡在 darwin 符号链接权限，直接复用已有的完整 `.cache/electron-builder` 目录。
2026-12-02 最终重建补充：系统 Electron 缓存仍不可写时，可加
`--config.electronDist=node_modules/electron/dist` 复用本地 Electron 33.4.11，避免下载 115MB；
若 7za 报 `Cannot create symbolic link ... darwin/10.12/lib/libcrypto.dylib`，这是 Windows 构建不需要的
macOS 符号链接，使用项目内已解压的 `winCodeSign-2.6.0`，或提供无符号链接的 winCodeSign 7z；不要因此关闭
`signAndEditExecutable`。

### G2. verify-package / verify-packaged-main 使用项目内 TEMP
这两个脚本解包安装包 / asar 时如果直接用系统 `tmpdir()`，在受控环境会报「解包失败」或
「unable to open database file」，不是安装包坏了。现在两个脚本都自动把临时目录固定到
`gongkao-app/.cache/tmp`（并同时设置子进程的 `TEMP`/`TMP`）；新增类似脚本时照做，不要依赖系统临时目录。

### G3. 源码改了主进程后，恢复验证必须重新 build
**本轮实例**：给内容包服务加 `GONGKAO_CONTENT_PACK_ROOT` 后直接跑 verify-recovery，Electron 加载的是
旧 `out/main`，测试包路径未生效，恢复用了 starter 18 题。先 `npm run build` 再跑。
同理，`verify:live` / `verify:recovery` 读的是 `out/`，不是 TypeScript 源码。

---

## 七、给下一次的快速自检清单

- [ ] 改完源码：`npm run typecheck && npm run test && npm run build && npm run lint`
- [ ] 界面改动：`npm run verify:ui`（须先 build）
- [ ] 要出安装包：`npm run build` → `package`（固定 release 输出）→ `npm run verify:package`
- [ ] **要验证「打包后能用」：`npm run verify:packaged-main`**（不开窗口跑真实 main bundle + IPC 端到端）
- [ ] 一键全验证：`npm run verify:all`
- [ ] 新增 save/get 配对：补一条往返测试
- [ ] 新增 IPC 通道：contract → Zod → handler → preload 白名单，四步缺一不可，且**确认渲染层真的调用了**
- [ ] 新增「Layout 之外」的路由：自己加载所需 store
- [ ] 启动 Electron 前：`Remove-Item Env:\ELECTRON_RUN_AS_NODE`
- [ ] 不要用 PowerShell 文本管道改含中文的文件

---

## 八、验证体系总览（当前 10 层）

| 命令 | 覆盖什么 | 用例数 |
| --- | --- | --- |
| `npm run typecheck` | 主/渲染进程类型安全 | 0 错误 |
| `npm run test` | 业务逻辑 + 真实 SQLite 集成 | 277 |
| `npm run build` | 构建产物可生成 | — |
| `npm run lint` | 代码规范 | 0 问题 |
| `npm run verify:preview` | 静态截图 + pageerror 门禁（无头 Edge） | 14 页 |
| `npm run verify:content` | 内容包 manifest / sha256 / 题量 / 题干唯一 | 2 包 |
| `npm run verify:ui` | **界面真实渲染 + 交互行为断言**（浏览器 DOM + 真实鼠标点击/拖拽） | 26 |
| `npm run verify:recovery` | **真实损坏 SQLite + 6 万题测试包**恢复成功/进度/取消/隔离（测试数据不随包） | 11 |
| `npm run verify:live` | **真实 Electron 窗口 + 真实 SQLite 全链路点击**（含真实内容包首导） | 40 |
| `npm run verify:package` | **安装包完整性**（版本/三件套/关键模块/原生模块/内容包） | 11 |
| `npm run verify:packaged-main` | **打包后的主进程真实运行**（93 IPC + 内容包 + 端到端业务链路） | 20 |

> `verify:live` 用 `--exe=<打包后的 exe>` 还能对**安装包解包产物**跑同一套 40 项真实点击，
> 这是「打包后实际运行验证」的直接证据。安装器快捷方式通过 `build/installer.nsh` 附加
> `--no-sandbox --disable-gpu --disable-breakpad`，已实测桌面快捷方式可正常启动。


## 2026-11-27 题目/试卷结构轮的新坑

1. **Edge 地址栏自动补全会给 URL 追加字符**：UIA `SetValue` 后直接 Enter，实测访问 `papers/199290` 变成 `papers/199290a`，页面 404 / UIA TextPattern 随后失效。修复：SetValue 后先 `SendKeys {ESC}` 关闭内联建议，再聚焦地址栏按 Enter。
2. **长 `javascript:` 书签脚本会被当成搜索/不执行**：含换行/空格或较长脚本时 Chrome 会把它送 Bing。修复：用 esbuild 压成单行，外层保留 `javascript:void(...)`；更长的抓取脚本改为先 fetch 本机 `/crawler.js` 再 `eval`。
3. **HTTPS 粉笔页面 POST 到 `http://127.0.0.1` 不是立即完成**：CORS + Private Network Access 会让前几秒看起来“没反应”，但实测可成功；必须在页面里用 `fetch` + `Access-Control-Allow-Private-Network: true`，并等 Promise 完成。换端口可能重新触发权限，抓取服务固定同一端口（8788）。
4. **粉笔原卷 PDF 接口有账号频率限制**：批量请求后返回 403 `您创建练习的频率过高，请稍候再试`，此时换 `exercise/{id}` 或加 `checkId` 都无效。不能绕过；应先用只读 solutions 接口保存结构化题目，PDF 改为冷却后低速补，或用真实结构数据本地渲染干净 PDF 兜底。
5. **内容包扫描会导入所有内置包**：同时保留旧 130 题包和新 3280 题包时，首启导入 3410 题，旧包的粉笔原始 source 也重新出现。修复：只保留一个新包，旧包归档到 `.cache/archive/`，不要只改 extraResources 而忘了开发目录。
6. **同题干不同题被指纹静默合并**：资料分析大量共用「能够从上述资料中推出的是：」；只按题干 SHA-256 会让 3,280 道变成更少。修复：内容包给每题写 `fingerprintKey`（Fenbi 题目 id），导入器指纹包含它；verify-content-pack 同步按 key 校验。
7. **BOOTSTRAP_DDL 不能提前给新列建索引**：老库执行 `CREATE TABLE IF NOT EXISTS questions` 不会补列，紧接着 `CREATE INDEX ON questions(has_images)` 会直接报 `no such column`，导致启动/恢复失败。修复：新列索引放到列迁移之后（v6 migration）创建。
8. **省考旧联考卷名括号里带十几个省名**：直接当 source/文件名会产生 `/`、超长名称和路径问题。修复：`tools/fenbi-normalize-regional-catalog.mjs` 把长串统一记为「联考」，只保留乡镇/县级/春季/秋季等有效短卷别，并按 paperId 重命名已下载文件。
9. **93MB 内容包首导更慢**：`verify:live` 的“题库工作台”等待需给足时间；首导成功后后续幂等。构建内容包时 `TEMP/TMP` 必须指向项目 `.cache/tmp`，否则 esbuild 清理系统临时文件会 `Access is denied`。

---

## 九、真实题库 / 源数据回填轮的新坑（2026-11-28）

1. **BOOTSTRAP_DDL 不能给「老库还没有的列」建索引**：v7 给 `questions` 加 `external_id/region` 时，如果把
   `CREATE UNIQUE INDEX ... ON questions(external_id)` 放进 BOOTSTRAP_DDL，旧库先执行 `CREATE TABLE IF NOT EXISTS`
   （不补列），紧接着建索引就会 `no such column: external_id`，整个应用启动失败。正确做法：新列索引只放在
   `MIGRATIONS` 的 v7 `up()` 里，等 `migrateColumns` 补列之后再建；BOOTSTRAP_DDL 只建新库已有的列。
2. **源题库导入必须把「图片下载」放在写库之前**：地区卷 JSON 的 `<img src>` 是远程地址，若先写题再逐张下载，
   一张失败就会产生「半套卷」。现在 `buildPaperDtos` 先收集整套卷图片并全部缓存到 `历年试卷/题库/.build/assets`，
   全部成功后才 `executeImport` + `paper_questions`；失败按套卷汇总，不写半套。
3. **试卷页不要只按 `questions.source` 聚合**：地区卷未导入时没有 `papers` 行，如果只读 `paper:listSources`，
   用户会以为「只有 36 套」。现在 `PapersPage` 合并 `paper:listSources`（已入库）与 `source:library`（源数据），
   未导入行明确标注「未导入·源数据可用」，点击行才导入，避免把源数据误显示成已在题库。
4. **专题默认题量必须按「模块」而不是「每个知识点」**：给每个知识点默认 5 题，会让一个模块有几个知识点就
   出几十题，且题量与用户预期不符。现在 `DrillsPage` 每个模块默认分配 15 题（在已选知识点间轮询分配），
   单个知识点默认 15 题；用户可手动改数字。
5. **属于真题卷的题不能直接删**：`paper_questions` 外键级联删除会让整卷缺题、题量失真。现在
   `deleteQuestions` 检测到题目仍属于试卷时直接拒绝并列出卷名；`mergeDuplicates` 会把被合并题的
   `paper_questions`（卷面题号/章节位置）迁移到保留题。
6. **源索引不是「有行就完整」**：导入单套地区卷会增量写索引，但历史上可能只写过一套；`ensureSourceIndex`
   必须看 `source.index.complete` 标记，而不是 `COUNT(*) > 0`，否则回源修复会找不到其余卷的题。
7. **v3 老库迁移测试要同步 schema 版本**：加 v7 后 `migration.test.ts` / `dbRestore.test.ts` 的
   `user_version` 断言要改为 7，否则会把「迁移成功」误报成失败。

---

## 十、全按钮实测 / 运行逻辑复核轮的新坑（2026-11-30）

1. **题组视图里非当前题的控件会作用到当前题**：`QuestionCard` 的选项/文本框/提交按钮都调用
   store 的 `selectOption/submitCurrent`，而 store 只认 `index`。在多题分屏里点第 2 题的 B，
   实际改的是第 1 题。修复：`QuestionCard` 的 `locked` 加入 `!active`，非当前题全部只读。
2. **非显式提交路径重复发送已提交答案会刷新 `answered_at`**：切题/收藏/存疑/错因原来把
   `per.userAnswer` 再发一次，主进程走 `attempted=true` 分支，把旧会话记录的时间刷新为现在，
   会让已订正的错题重新变成「最近一次作答」。修复：这些路径一律传 `userAnswer: null`，
   只有 `submitCurrent` 带真实答案。
3. **编辑内容包题会丢掉 `fingerprintKey`**：`saveQuestion` 更新时无条件用普通题干指纹，
   同题干题会撞唯一索引；内容包重导入按 keyed 指纹找不到，转而按 externalId 插入又撞唯一约束。
   修复：更新时沿用 `row.externalId` 作为 fingerprintKey；回源修复题干时同步重算；
   导入器/内容包建卷增加 externalId 兜底匹配。
4. **错题变式组卷的种子题被避重窗口过滤**：错题本身必然在「最近作答」集合里，先过滤再找种子
   会得到 0 题。修复：`wrong_variation` 不预先过滤题池，只对变式候选应用避重；该模式默认不避重。
5. **组卷把全库整行读进主进程**：图片以 base64 内嵌在题干/材料里，整行 select 会加载数百 MB。
   修复：只投影 id/type/module/subModule/difficulty/source/year/hasImages/region。
6. **`weightedShuffle` 是 O(n²)**：每轮 reduce 权重和再 splice；8.8 万题会卡死。修复：改成
   Efraimidis–Spirakis 加权抽样，只取前 k 个，O(n log n)。
7. **内容包取消标志全局且永不复位**：取消一次后本次进程内 `restoreFromBundle/repoImport`
   永久返回「已取消」。修复：新增 `beginContentOperation()` 在每个顶层操作入口复位。
8. **恢复回滚会盲删原库**：`rollbackQuarantine` 无条件 `rmSync(dbPath/-wal/-shm)`；若隔离
   rename 失败，原库仍在原位置，会被直接删除。修复：记录 preExisting 与成功隔离集合，
   只删「本次确实新建」的文件。
9. **导出丢 `externalId/region`**：JSON/CSV 重新导入后内容包题指纹变普通指纹，整批复制成
   重复题。修复：导出携带 externalId/region/fingerprintKey，CSV 增加两列并补齐映射；
   `jsonValueToDto` 读取 region。
10. **全库查重按唯一指纹分组永远为空**：`fingerprint` 有唯一索引，正常库不可能重复。修复：
    改为按 `normalizeStem(stem)` 分组，能扫出同题干但不同 fingerprintKey/普通指纹的重复题。
11. **填空提示「多空用 | 分隔」但判分不拆**：正确答案是数组时按提示作答必然判错。修复：
    `gradeAnswer` 对 fill_blank 先按 `|` 拆分再逐空比较。
12. **默认单题模式不显示材料**：材料分屏只在 `viewMode==='multi'` 渲染，默认 single 下
    资料分析题只看到题干。修复：单题模式把材料内联到题目卡内。
13. **新建笔记保存后不回填 id**：连续点保存会不断插入新笔记。修复：保存后用返回 id 更新
    `current`，后续保存走更新。
14. **`[[question:id]]` 链接永远不触发**：react-markdown 默认 urlTransform 会清空自定义协议。
    修复：urlTransform 放行 `gongkao-question://`。
15. **结果页与分析页得分分母不一致**：结果页用答对/总题，分析/分布用答对/已答。修复：统一
    为「有客观判分的题」正确率 × 100；主观题不计分，纯主观场次不进入得分分布。
16. **暂停时间被计入总用时**：做题页计时扣除暂停，交卷用墙钟。修复：`session:finish` 接收
    `pausedTotalMs`，主进程按墙钟减暂停计算。
17. **提交后不重置 `enteredAt`**：切题会把提交前的同一段时长再计一次，本题用时翻倍。修复：
    提交成功后 `enteredAt = Date.now()`。
18. **题组解析面板固定在整个组底部**：用户会误认为属于最后一题。修复：解析面板跟随当前题
    渲染在题组内。
19. **PDF 路径可指向包内可执行文件**：manifest 的 `pdfFile` 未校验。修复：只允许包内
    `.pdf` 相对路径，打开前按 realpath 包含关系与扩展名校验。
20. **CSV 映射失败行被静默丢弃**：`csvRowsToDtos().errors` 没合并进导入结果。修复：
    `import:execute` 把解析失败项合并进 `summary.failed`。
21. **同批重复行不走 skip/overwrite/keep**：第一批插入后 `existingMap` 未更新，第二行撞
    UNIQUE。修复：插入成功后把 fingerprint/externalId 写回批次映射。
22. **只点固定按钮的 UI 验证会漏问题**：新增 `tools/verify-all-buttons.mjs`（`npm run
    verify:all-buttons`），遍历每个页面，点击所有可见按钮/勾选框/折叠项，状态变化后继续
    点击新出现的控件，并遍历每个 `<select>` 的所有选项，任何 pageerror 即失败。

## 2026-11-30 粉笔一键更新器轮

1. **PowerShell 5.1 把无 BOM UTF-8 脚本按 ANSI 读**：`uia-fenbi-inject.ps1` 里直接写「粉笔 / 新建标签页」正则会乱码。修复：用 `[char]0x7C89` 等码点拼字符串，脚本保持 ASCII；中文只放注释/输出仍可能乱码，关键判断不依赖中文。
2. **Edge 地址栏内联补全会给 javascript: URL 追加字符**：`SetValue` 后必须 `ESC` 关闭建议，再确认 omnibox 值与目标完全相等、焦点仍在地址栏，才发 Enter；否则会被当搜索。
3. **UIA 抓取必须只复用用户标签页**：更新器不新开/关闭/重启 Edge；没有粉笔/空白标签页时报 `E_NO_REUSABLE_TAB` 并提示用户手动打开，不能偷偷 Ctrl+T。
4. **PowerShell stdout 编码不是 UTF-8**：`spawnSync` 读 PS 中文输出会乱码。修复：PS 把结果 JSON 以 UTF-8 写入 `-Out` 文件，Node 读文件解析；stdout 只作日志。
5. **申论小模考用 `[materialid]311444[/materialid]` 引用材料**：只读 `materialIndexes` 会得到空材料且题干残留标记。修复：按 id 在 `solutions.materials` 里关联，题干去掉标记；没有标记的“认真阅读给定资料”导语题挂整卷材料。
6. **行测/申论题目 id 会碰撞（如 23911）**：`questions.external_id` 有全局唯一索引，后导入的题会被静默跳过，试卷缺题。修复：申论 externalId/fingerprintKey 统一加 `shenlun-` 前缀；两包交集实测 0。
7. **整个 `JSON.stringify(questions)` 超 V8 字符串上限**：申论内嵌 5,700+ 图片后单字符串 >512MB，报 `RangeError: Invalid string length`。修复：导入器按 150 题分片写 `.build/shenlun-questions/part-*.json`，内容包 `--source-dir` 合并。
8. **答案镜像重建会删掉已生成 PDF**：`fenbi-answers-mirror.mjs` 原先 `rmSync` 整个答案目录；申论镜像也会每次复制 1,652 个 JSON。修复：两者都改为增量（目标存在则跳过），PDF 原样保留。
9. **每次重跑申论导入都重新下载 5,731 张图**：无 URL→文件索引。修复：`shenlun-assets/index.json` 持久化；实测第二次导入 0 下载 / 5,731 复用，13 秒完成。
10. **端口 8788 的旧回传服务会让新更新失败**：更新器预检端口，识别命令行含 `shenlun-capture-server.mjs` 的旧进程并停止；其他程序占用则报 `E_PORT_IN_USE`，不误杀。
11. **fatal 直接 `process.exit` 会遗留回传服务子进程**：在登录失败/无标签页/注入失败前先 `stopServer()`，再退出；`finally` 也会清理。
12. **内容包版本不递进，应用不会重新导入**：更新器用 `YYYY.MM.DD.HHmmss` 作为新版本号，保证 `content:ensureBundled` 识别变更。

## 2026-11-30 确认框自动取消轮

1. **原生 `window.confirm` 无法自动关闭**：它由 Chromium 原生对话框实现，会阻塞渲染进程，JS 定时器无法执行；用户不点就一直挂着。修复：新增 `components/common/confirm.ts` + `ConfirmHost.tsx`，所有删除/覆盖/关闭确认改为 `await confirmDialog({...})`，默认 12 秒倒计时自动取消，并支持 X / Esc / 点击遮罩取消。
2. **`confirmDialog` 是异步的**：替换后所有 `if (!window.confirm(...))` 必须改为 `if (!(await confirmDialog(...)))`，同步 `requestClose` 改为 `async`；否则 Promise 永远为真值，确认框会被绕过。
3. **新确认请求必须结算旧请求**：同一时间只保留一个确认框；`confirmDialog` 顶掉旧请求时让旧 Promise 以 `false` 结束，避免调用方永久挂起。
4. **测试不能再等原生 dialog 事件**：`verify-live-app` 改为等待 `role=alertdialog`、点击其中的「删除」，并在练习历史步骤故意等待 12 秒验证自动取消后勾选仍保留。

## 2026-11-30 后台导入 / 恢复测试残留轮

1. **整页导入挡住应用**：首次启动 `boot.state='importing'` 直接返回全屏 BootShell，导入 60 秒内用户什么都点不了。修复：DB 健康即进入 Layout；导入放后台，右上角小进度卡，完成后响铃 + 重挂当前路由刷新数据。
2. **内容包分片一次性展开会 OOM**：895MB 申论包 60 个分片全部 `jsonValueToDto` 常驻，Electron 默认 ~2GB 堆直接 `FATAL ERROR: Reached heap limit`（`app.commandLine.appendSwitch('js-flags', '--max-old-space-size=4096')` 实测也压不住）。修复：`createLazyShards` 惰性分片（数组 Proxy + has trap，兼容 tests 的 flat/reduce），一次只解析一个分片。
3. **同步校验阻塞主线程**：`verifyContentPackDirectory` 一口气同步校验 60 个分片，界面按钮看似可见但点不动。修复：导入路径改用 `verifyContentPackDirectoryAsync`，每片 `yieldToEventLoop()`；导入循环本来就有 yield。
4. **试卷关联/溯源仍会二次展开全部分片**：`importPackPapers`/`backfillProvenance` 原来遍历 shards 重新计算指纹。修复：导入时顺手收集 `externalId → fingerprint`，最后只用轻量 Map/rows。
5. **单包 version 不能代表所有内置包**：`content:status.bundledPack` 只是最大的一个包，`lastPack` 匹配它时另一包可能还在导入。修复：状态增加 `bundledPacks/importedPacks/bundledImportRunning`；启动测试按「全部包 state 匹配 + running=false」或题目总数稳定判断。
6. **恢复测试会留下“数据库恢复”窗口**：`verify-recovery` 中断时 Electron 主进程可能脱离启动器进程树，`taskkill /T child.pid` 杀不到；用户会误以为自己的库坏了（路径 `.cache/recovery-verify/corrupt.db`、recovery-stress 60000 题）。修复：`killRecoveryElectron()` 按命令行 `recovery-verify` 清理测试专用 Electron，启动前和 finally 都调用。

## 2026-12-02 个人数据 JSON / 笔记去重 / 专题树轮

1. **同一道题反复保存笔记会不断新增行**：笔记编辑器保存后没回填 id 的历史问题，叠加「无 id 即 insert」路径，导致一题多条笔记；个人数据 JSON 也会出现重复。修复：schema v9 用 `ROW_NUMBER()` 清理同一 `target_id` 的重复 question 笔记（只留 `updated_at` 最新），再加 partial unique index `notes_question_target_uq`；`saveNote` 对 question 先查最新一条并 update，无 id 调用也不会重复插入。验证：`tests/notesSearch.test.ts` 新增用例。
2. **「桌面」不是稳定的绝对路径**：企业 OneDrive / 重定向桌面 / 受控环境可能让 `app.getPath('desktop')` 不可写。修复：`resolvePersonalDataRoot()` 按「桌面 → 文档 → userData → 项目 .cache」逐级尝试，全部失败才抛错；`GONGKAO_PERSONAL_DATA_DIR` 可强制覆盖；写文件用同目录临时文件 + `renameSync` 原子替换，避免半截 JSON。
3. **启动就同步大 JSON 会拖慢主进程**：错题/收藏/笔记/练习历史可能很大。修复：创建目录是同步且轻量；集合/历史同步延迟 1.5 秒执行并 `.unref()`，交卷/删除/笔记保存后才触发对应同步，不在启动关键路径阻塞窗口。
4. **0 题考点被 `disabled` 会让人以为功能坏了**：用户明确要求「再细的模块都要能点，没有题库就提示没有」。修复：`HomeTopicTree` 所有节点都保留「去练习」按钮；`HomePage.startPractice` 对 0 题设置明确文案「「X」暂无专项题目」并滚到顶部，不置灰、不静默。
5. **展开/收起状态每次重置**：树组件原先用局部 state，切页即全展开。修复：`ui.topicTree.collapsed.v1` 存折叠集合（不是展开集合），模块键 `module:<section>:<module>`、节点键 `node:<section>:<module>:<path>`，跨页面/重启保持上次状态。
6. **统计口径混用「源卷总数」与「真实卷数」**：`catalog.json` 全量 7,474 套含 6,706 套模拟卷；旧文档只统计 768 套真实卷。两者都不是错，但必须写清范围。当前 UI 的 `source:library.totalPapers` 返回 7,474；文档同时列「全部」与「仅真实卷」，不要让用户以为数据丢了。
7. **自动化环境里 Electron 主进程可能是 Low Integrity，桌面 mkdir 报 EPERM**：这不是代码权限写错——同一路径用系统 Node/PowerShell 可创建，Electron 进程令牌为 `S-1-16-4096`（Low），无法在 Medium 的 Desktop/Documents 下创建目录；日志会显示「无法创建个人数据目录 … EPERM」。正常从桌面快捷方式/Explorer 启动的安装版是 Medium。兜底措施：①NSIS `customInstall` 安装时先创建 `$DESKTOP\gongkao-xiaojiu` 及子目录；②应用启动仍调用 `ensurePersonalDataLayout()` 补建；③自动化测试可预先创建目录（必要时用 `icacls /setintegritylevel (OI)(CI)L` 让 Low 进程可写）再启动。不要把它误判成用户磁盘只读。

## 2026-12-02 方案 A（JSON 真源 / SQLite 缓存）轮

1. **每答一题重写整套 JSON**：`session:saveAnswer` 同时调用 `schedulePersonalSync`，300ms 后重写该卷、400ms 后重写错题/收藏/笔记；正常答题节奏下等于每题整文件重写。修复：答题路径只写 SQLite，收藏/笔记显式操作、交卷、启动检查、关闭应用时才导出。
2. **manifest 把自己算进 sha256**：导出时 `walk()` 扫到旧 `manifest.json` 并写入 `files`，随后覆盖 manifest，校验永远「sha256 不一致」。修复：`walk()` 明确跳过 `manifest.json`；manifest 最后写。此坑导致关闭保存误报失败，必须保留回归测试。
3. **JSON 导入必须放事务里**：导入会话/作答/笔记/收藏是多表写入；中途失败留下半套库比不导入更糟。修复：`importAllUserData` 用 `ctx.raw.transaction` 包住，最后才写 `data_meta.userdata.rev`。
4. **真题卷实时判分会提前进错题**：`saveAnswer` 每次 `refreshLatestOutcome`，答错立刻进 `question_latest_outcome`，与「交卷后统一对答案」冲突。修复：`grading_mode='deferred'` 时只存原始答案、`is_correct`/`graded_at` 留空且不刷新物化表；`finishSession` 先 `gradePendingAnswers` 再计数/写快照。
5. **`ATTEMPTED_SQL` 与 `RAW_ATTEMPTED_SQL` 不能混用**：全局统计/错题/预测分只看 `graded_at`，会话答题卡/已答计数看原始答案。混用会让未交卷真题卷提前进统计，或答题卡答了不计数。
6. **JSON 不是 SQLite 的同步镜像**：方案 A 下 `user-data` 是权威源，`gongkao.db` 可删除重建；`行测/申论/错题/收藏/笔记/练习历史` 只是派生视图。文档和 UI 不能再说「SQLite 主库 + JSON 备份」。

## 2026-12-02 桌面交付 / 题库导出轮

1. **`release/win-unpacked` 不完整时双击 exe 报「找不到 ffmpeg.dll」**：这是 electron-builder 中断/文件被占用后留下的半成品目录（缺 `ffmpeg.dll`、`libEGL.dll`、`icudtl.dat`、`locales/` 等 Electron 运行时），不是安装包坏。安装包 `setup.exe` 内的 `$PLUGINSDIR/app-64.7z` 是完整的。修复：不要直接运行半成品 `win-unpacked`；用 `7z x setup.exe` + `7z x $PLUGINSDIR/app-64.7z` 重新解出完整目录，或直接安装 setup。交付前用 `verify:package` 检查运行时文件清单。
2. **整库导出 JSON 一次 `JSON.stringify` 会 2GB 堆 OOM**：内容包题库含 base64 图片，9,000+ 题整库约 700MB+；旧实现先 `listQuestionsForExport` 全量读入、再 `buildExportJson` 复制一份，实测 `FATAL ERROR: Reached heap limit`。修复：`question:export` 改为 COUNT → 保存对话框 → SQLite `iterate()` 逐题 `JSON.stringify` 写入同目录临时文件 → `fsync` → rename；取消时只做 COUNT，不读题目内容。CSV 同样流式写，失败/不可表达时删除临时文件。
3. **同 source 不同 id 撞 `papers.source` 唯一索引**：内容包/源题库/旧版包的同一套卷可能以不同 db id 入库（catalog 重复 source、历史 id 方案），`INSERT ... ON CONFLICT(id)` 不会处理 source 冲突，整包导入报 `UNIQUE constraint failed: papers.source`。修复：导入前按 source 查已有行并复用其 id（manifest id 只作别名），`paper:startSource` 在传了 paperId 但库内不存在时按 source 兜底解析。回归：`tests/contentPack.test.ts`「试卷 source 唯一冲突」。
4. **启动 `.cmd` 里直接写中文 exe 名会「找不到文件」**：Windows cmd 按当前 ANSI 代码页读取批处理，UTF-8 无 BOM 的中文文件名会乱码；换行用 LF 也可能让 `goto/label` 失效。修复：启动器内容保持纯 ASCII + CRLF，用 `for %%F in ("...\win-unpacked\*.exe")` 通配拿到真实路径，并在启动前检查 `ffmpeg.dll` 是否存在；`.cache/launch-app.cmd` 等旧快捷方式统一转调同一逻辑。
5. **成绩不能用「答对/已答×100」统一计算**：不同试卷模块题量不同（130/135 题、资料 20/25 题），每题分值也不相等。修复：新增 `services/scoring.ts`——行测优先用 `chapters.presetScore`（39 套真题每套合计 100）按章节实际题量逐题分摊；申论解析题干「（10分）」等声明分后折算为 100 分制（行测/申论统一 100 分卷）；无固定卷面的练习按模块权重折算为 100 分制。结果页同时显示百分制与「卷面得分/100」。
6. **验证用的假数据不能进默认个人目录**：`verify:live`/手工调试曾把 E2E 会话、`智能组卷（历史自动关联）`测试卷写入默认 `%APPDATA%/公考小究` 或桌面 `gongkao-xiaojiu`，用户会看到假题。修复：测试统一使用 `.cache/...` 隔离目录；本次已将受污染目录整体备份到 `gongkao-app/.cache/fake-data-backup-*` 后移除，正式应用重新生成干净数据。以后排查不得把测试数据写进默认目录。
7. **直接双击 `win-unpacked\公考小究.exe` 时 cwd 是 `win-unpacked`，源题库找不到**：`resolveSourceRoot` 原先只查 `app.getAppPath()` 与 cwd 直下，导致只有从项目根启动器打开才看得到 7,474 套；直接双击 exe 会显示「没有找到可用的源题库目录」。修复：从 exe 所在目录和 cwd 逐级向上（最多 5 层）查找 `历年试卷/题库`，设置 / 环境变量仍优先；安装版仍只带两个内容包，文档已注明要用全量源卷请运行项目内 `release/win-unpacked`。
8. **每次进入历年试卷页都重新传输 8.68MB 源卷明细，越用越卡**：`source:library` 把 7,474 套卷的章节描述全部传给渲染层，PapersPage 每次挂载都重新分配；组卷 / 快速练习弹窗也各拉一次。修复：①主进程缓存概览（按 catalog mtime + 入库签名失效）；②列表不再传 `chapters` 描述（8.68MB → 3.6MB）；③弹窗改用轻量 `source:stats`（约 28ms）；④试卷页 60 秒渲染层缓存，导入后主动失效；⑤Electron 加 `disable-http-cache` 与 100MB 磁盘缓存上限。实测连续 6 轮「首页 ↔ 历年试卷」导航后 JS 堆 26.3MB 不增长、DOM 节点数稳定。
