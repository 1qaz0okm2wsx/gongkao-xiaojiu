# 本次会话 7def2ebf · 用户消息全文（会话记忆）

- 来源：`C:/Users/lmh12/.claude/projects/C--Users-lmh12-Desktop-----\7def2ebf-29fa-4350-8cc0-35306d57397f.jsonl`
- 时间范围：2026-12-28 → 2026-12-30（进行中）
- 提取规则：两类来源合并 —— ① `type:"user"` 的人工输入；② 任务进行中追加的 `queue-operation` enqueue 人类消息（标〔中途〕）。已剔除续接摘要、task-notification、/command、local-command、[Request interrupted]、system-reminder、/compact、Hookify 报错回显。
- 条数：19 条（其中〔中途〕8 条）；总字符：44193

---

## #1　2026-12-28 11:51

拉取https://github.com/1qaz0okm2wsx/gongkao-xiaojiu项目到项目文件夹中

## #2　2026-12-30 07:29

本地有token，将仓库改为任何人可见可以下载的，然后再从镜像站中下载拉取下来

## #3　2026-12-30 07:30　〔中途消息〕

git里面你自己读取，不要一直让我登录[Image #1]

## #4　2026-12-30 07:38　〔中途消息〕

下载采用https://gh-proxy.com镜像站，多并发最大程度下载

## #5　2026-12-30 07:38　〔中途消息〕

下载采用https://gh-proxy.com镜像站，多并发最大程度下载，下载到项目文件夹中要快

## #6　2026-12-30 07:52

不仅要有源码，而且还要有[Image #2] ，只是安装包不需要下载
[image]

## #7　2026-12-30 07:53　〔中途消息〕

不仅要有源码，而且还要有[Image #2] ，只是安装包不需要下载，还有就是，下载的时候时刻显示，不要等下下载完了，再执行

## #8　2026-12-30 07:57　〔中途消息〕

为什么里面下载为止还是只有[Image #3] 一个git文件夹，都说了，全部下载到项目文件夹中

## #9　2026-12-30 09:28

"C:\Users\lmh12\Desktop\公考小究\docs"里面的记忆文件为什么只有一个，不是有很多吗？顺便查看在claude code的项目文件夹里面的会话历史里面是否有记忆文件保存整理放到文件夹中

## #10　2026-12-30 09:32

把github上的，以及本地claude code的记忆内容整理后放进文件夹中

## #11　2026-12-30 10:06

查看项目所有文件和代码，项目还有哪些没有实现和待完善的多搞几个子智能体进行仔细查看，不要改动代码，只做分析测试和打包运行、说明

## #12　2026-12-30 10:39

查看下买你的问题是不是有，真实存在，如果有就将全部内容放进待完善的文档中：

<pasted_content id="88bd">
# 公考小究 · 项目待办与缺陷审计报告

> **审计时间**：2026-12-20
> **审计范围**：`gongkao-app/src/**`、`gongkao-app/shared/**`、`gongkao-app/scripts/**`、`gongkao-app/tests/**`、`tools/**`（~80 个脚本）、项目根目录全部文档（README / IMPROVEMENTS / PROGRESS / 项目现状总览 / 问题清单 / 问题追踪 / 已完成问题 / 公考应用.txt / docs/FENBI_UPDATE.md）、题库源数据全量（`历年试卷/`）
> **审计方法**：静态逐行读码 + 脚本差集分析（IPC 契约↔渲染层调用、路由可达性、孤儿组件、DB 列/索引引用、文档断言↔代码实现）+ 真实 SQLite 运行时探针复现 + 全量语料扫描 + 实际执行 `typecheck` / `lint` / `test` / `build`
> **重要声明**：**本次审计未修改项目任何代码**。所有临时探针文件与临时目录均已删除，`git status` 全程保持干净。

---

## 0. 执行摘要

**这不是一个「到处是 TODO」的半成品。** 代码质量基线很高：类型检查、代码规范、单元测试、构建全部通过；主进程无桩代码；IPC 契约与实现零漂移；数据库 21 张表零未引用列、零未引用索引。

**真正的问题是三类**：

| 类型 | 说明 | 数量 |
|---|---|---|
| **实现了但用户点不到** | 后端完整、渲染层零调用；或组件从未挂载导致整页不可达 | 11 个 IPC 通道 + 4 个孤儿组件 |
| **文档写了但代码没有** | README / 总览 / 任务书 / PROGRESS 都宣称「✅ 已实现」，实际不存在 | 8 项 |
| **逻辑写了但永远走不到** | 分支条件恒假、口径漂移、死代码 | 30+ 项 |

**最严重的两类**：

1. **5 个 P0 数据丢失级缺陷**（其中 4 个已用运行时真实 SQLite 复现）：申论回源修复全链路失效、`mergeDuplicates` 删除的题重新导入即复活、错题覆盖恢复触发外键违例导致**整个个人数据恢复全盘回滚**、450 套行测卷因一道空题干整体无法导入。
2. **7 个 P1 安全缺陷**：明文 HTTP 守卫可被公网域名绕过导致 **API Key 明文外发**、`safeStorage` 不可用时**静默明文存储密钥**且不告知用户、`packId` 路径穿越写出数据目录之外、IPv4-mapped IPv6 绕过 SSRF 守卫、CSV 公式注入、恢复备份后旧缓存反向覆盖更新的个人数据、恢复流程的安全副本丢失 WAL。

**验证体系存在「虚假信心」**：`verify:ui`（25/25）与 `verify:all-buttons`（ALL PASS）**从未启动 Electron**，全靠注入假 `window.api` —— 把主进程、preload、SQLite、所有 IPC handler 全部删掉，这两个脚本依然 exit 0。

---

## 1. 基线：工具链全绿，问题全在语义层

| 检查项 | 结果 |
|---|---|
| `npm run typecheck` | ✅ 通过（main + renderer，0 错误） |
| `npm run lint` | ✅ 通过（0 错误 0 警告） |
| `npm test` | ✅ **428 通过 / 60 文件**（5 skipped） |
| `npm run build` | ✅ 通过（渲染层产物 2.83 MB 单文件） |
| IPC 契约 ↔ handler 漂移 | ✅ **无**（103 通道双向全匹配，102 个有 Zod 校验） |
| DB 表 / 列 / 迁移 | ✅ 21 张表、v4–v14 全在、**0 个未引用列、0 个未引用索引** |
| 主进程桩代码 | ✅ **0 个**（无空函数体、无空 catch、无 `not implemented` 抛出、无永久关闭的开关） |
| `textDiff` / `flushRegistry` / `composeTargets` 等 lib 模块 | ✅ 全部有真实调用方 |

**运行时复现使用的探针全部在项目外或已删除**，复现结论见下文每条标注。

---

## 2. P0 — 会丢数据 / 功能实际不可用

### P0-1　申论 `external_id` 命名空间错位 → 回源修复全链路失效 + 13 个 id 与行测撞车覆盖

**运行时已复现**

- 申论 DTO 存的是 `shenlun-${id}`
  `src/main/services/sourceLibraryService.ts:2662`
  ```ts
  const externalId = `shenlun-${question.id}`;
  ```
- 但源索引写入的是**裸数字 id**
  `src/main/services/sourceLibraryService.ts:1590-1598`
  ```ts
  bundle.solutions.solutions.forEach((question, index) => {
    insert.run(
      String(question.id),      // ← 裸 id，不是 'shenlun-' + id
      paper.paperId, paper.source,
      path.relative(root, json),
      positionById.get(Number(question.id)) ?? index, now);
  });
  ```
- `repairQuestion` 按 `externalId` 查索引（`:1851`）→ 申论题永远查不到。

**运行时实测输出**：

```
申论题目入库 external_id 样例: [{"externalId":"shenlun-23900"}]
索引表 external_id:            "23900"
external_id LIKE 'shenlun-%' 的行数: 0

申论回源修复 audit 结果:
  {"checked":1,"issues":1,"repaired":0,"unresolved":1}
  message: "源索引中没有题目 shenlun-23900"
```

**id 撞车覆盖（运行时实测）**：

```
申论导入前 23911 索引行:
  {"paper_id":229,"paper_source":"2008年国家公务员录用考试《行测》题",
   "json_path":"国考\\2008\\...-229.json"}
申论导入后 23911 索引行:
  {"paper_id":239,"paper_source":"2008年上海市公考《申论》题",
   "json_path":"上海\\2008\\...-239.json"}
```

→ `source_question_index.external_id` 是主键，写入用 `INSERT OR REPLACE`（`:1583`），
**申论行直接覆盖同名行测行** → 那道行测题的回源被劫持到申论卷。

**全量 id 集合求交（我独立复算）**：

```
行测唯一 id 105,825　申论唯一 id 7,007　→　碰撞 13 个
23911, 21931, 4321, 5921, 1111, 3911, 9701, 4501, 19701, 19703, 2501, 7101, 18911
```

**根因**：`source_question_index`（`db/schema.ts:447-462`）**没有 `subject` 列**，无法同时表示行测与申论两个 id 空间。
**修法**：加 `subject` 列 + 统一命名空间（一次 schema 改动可同时解掉 P0-1 与 P0-2）。

---

### P0-2　申论索引存「申论相对路径」，回源却按「行测根目录」解析

**运行时已复现**

- `importShenlunSourcePaper` 调 `indexSinglePaper(ctx, root=申论根, …)`（`:3014`），`json_path` 存成 `上海\2008\….json`
- 但 `repairQuestion` 永远拿**行测根**（`:2272`），`path.join(root, indexRow.json_path)`（`:1881`）

**运行时实测输出**：

```
按行测根解析 json_path 存在? false
  → C:\...\历年试卷\题库\行测\上海\2008\2008年上海市公考《申论》题-239.json
按申论根解析 json_path 存在? true
  → C:\...\历年试卷\题库\申论\上海\2008\2008年上海市公考《申论》题-239.json
```

→ **任何申论修复都找不到源文件**。

---

### P0-3　`mergeDuplicates` 删题不写墓碑 → 合并掉的重复题下次导入即复活

**运行时已复现**

```ts
// src/main/services/questionService.ts:934（合并路径）
ctx.orm.delete(questions).where(inArray(questions.id, removeIds)).run();

// 对照 :626（普通删除路径）
rememberDeletedQuestions(ctx, deletedRows);
```

`importer.ts:265-274` 只跳过**有墓碑**的题。

**运行时实测输出**：

```
合并后墓碑 keys: []
被合并题仍在库中数量: 0
重新导入结果: {"imported":1,"skipped":1}
重新导入后被合并题数量（1=复活, 0=未复活）: 1
墓碑是否记录了 ext-merge-2: false
```

**连带损失**：`wrong_book_overrides` 是 `ON DELETE CASCADE`（`schema.ts:379`），合并时保留了收藏/存疑与最近作答，
**唯独丢了 kept/removed 覆盖** —— 而那条覆盖的全部意义就是「活过会话删除」。

**修法**：合并路径补一行 `rememberDeletedQuestions(ctx, deletedRows)`。

---

### P0-4　450 套行测卷整体无法导入（一道空题干即中止整卷）

**全量语料实证**

```ts
// src/main/services/sourceLibraryService.ts:1097-1098
if (stem === '') throw new Error(`题目 ${externalId} 题干为空`);
if (explanation === '') throw new Error(`题目 ${externalId} 解析为空`);
```

没有「跳过单题、继续导入」的降级路径 → 整卷失败（`importOnePaper` → `buildPaperDtos` 抛错）。

**我对 7,652 个行测源文件 / 908,687 题的全量扫描结果**：

```
含空题干题目的试卷：450 套（占 5.9%）　空题干题：592 道　空解析题：0 道
例：2019年上海市公务员录用考试《行测》题（A类）（网友回忆版）-87989.json
    2011年内蒙古自治区公务员录用考试《行测》题-209.json
    2008年北京市公务员录用考试《行测》题（应届）-47.json
```

→ 这 **450 套卷现在彻底导不进去**。

---

### P0-5　`wrong_book_overrides` 恢复触发外键违例 → **整个个人数据恢复全盘回滚**

**运行时已复现**

- 导出（`userDataService.ts:1233-1239`）写的是**全部** `wrong_book_overrides` 行，原始 `question_id`
- 但 `exportQuestions`（`:975-1006`）**刻意**把内容包题目排除在 `questions/manual.json` 之外：
  ```sql
  WHERE import_batch_id IS NULL
     OR import_batch_id NOT IN (SELECT id FROM import_batches
          WHERE source_file LIKE 'content-pack:%' OR 'source-library:%' OR 'source-compose:%')
  ```
- 恢复（`:2114-2127`）直接 `INSERT INTO wrong_book_overrides (question_id, …)`，**没有过 `mappedQuestion()`**
  （同函数 `importNotes:1909`、申论路径 `:2043` 等 **12 个兄弟导入器都走了**）
- `wrong_book_overrides.question_id` 外键指向 `questions.id`（`schema.ts:378-380`），且 `PRAGMA foreign_keys = ON`（`client.ts:819`）

**运行时实测输出**：

```
P0-5 questions/manual.json 是否包含内容包题 id: false
P0-5 恢复抛错: FOREIGN KEY constraint failed
P0-5 恢复后 questions 数量: 0
P0-5 恢复后 sessions 数量: 0
P0-5 恢复后 wrong_book_overrides 数量: 0
```

→ **一条数据都没恢复**。

**触发条件（重要）**：覆盖表引用的那道内容包题**没有被任何作答记录 / 笔记 / 申论草稿引用**。
（若被作答记录引用，`importSessions` 会从快照把题重建出来，外键就满足了 —— 这也是我前两次探针没能复现的原因。）

**修法**：恢复时改走 `mappedQuestion(ctx, undefined, questionId)?.id ?? null`，找不到就跳过并计数。

---

## 3. P1 — 安全（会泄漏密钥 / 可被利用）

### S-1　明文 HTTP 守卫可被公网域名绕过 → API Key 明文外发

**已实测**

`src/main/services/aiService.ts:246-278` 的 `isLocalServiceHost` 用**前缀匹配**判断主机名：

```ts
value.startsWith('127.') || value.startsWith('10.') || value.startsWith('192.168.') || …
```

**实测结果**：

```
http://169.254.169.254/latest  -> 明文 http 放行? true   ← 云元数据端点
http://10.evil.com/             -> 明文 http 放行? true   ← 可注册公网域名
http://127.0.0.1.evil.com/     -> 明文 http 放行? true
http://0.0.0.0:8080/            -> 明文 http 放行? true
```

而 API Key 就在 `Authorization: Bearer <key>` 头里（`aiService.ts:331`）。
→ 用户若被「本地 Ollama」类指引误导填了 `http://10.evil.com/`，**密钥会明文发往公网**。

**修法**：用 `net.isIP()` 解析字面量 IP 判断，禁止对**主机名**做前缀匹配；HTTP 仅允许 `127.0.0.1` / `::1` / `localhost`；封禁 `169.254.0.0/16`、`0.0.0.0`、`.local`。

---

### S-2　`safeStorage` 不可用时静默明文存储 API Key，且界面从不告知

`src/main/services/aiService.ts:198-210`

```ts
function encryptApiKey(plain: string): string {
  // safeStorage 在主进程可用（app ready 后）。不可用时明文前缀存储并标记，便于告知用户风险。
  try {
    const { safeStorage } = getElectron();
    if (safeStorage.isEncryptionAvailable()) {
      const buffer = safeStorage.encryptString(plain);
      return `enc:${buffer.toString('base64')}`;
    }
  } catch (error) {
    console.warn('[ai] safeStorage unavailable:', error);
  }
  return `plain:${plain}`;    // ← 明文落盘
}
```

注释说「便于告知用户风险」，但 `getAiConfigView`（`:156-167`）只返回 `hasKey: boolean`，**没有任何途径告知用户**。
对比同类实现 `contentRepoService` 是**直接抛错**「系统加密不可用，无法安全保存令牌」。

**修法**：与 `contentRepoService` 对齐 —— 加密不可用时**拒绝保存并提示用户**，不做静默降级；或至少在设置页显式红字提示「密钥未加密保存」。

---

### S-3　`manifest.packId` 未清洗 → 路径穿越写出 `user-data` 之外

`src/main/services/contentPackService.ts:304-307`（校验）与 `:785-787`、`:818-833`（落盘）

```ts
const packId = record['packId'];
if (typeof packId !== 'string' || packId.trim().length === 0) {
  throw new Error('manifest.json 缺少有效的 packId');   // ← 只查非空
}
…
const assetRoot = path.join(contentAssetsRoot(), manifest.packId);
const dest = path.join(assetRoot, relative);
mkdirSync(path.dirname(dest), { recursive: true });
copyFileSync(source, dest);
```

**实测**：

```
path.join(contentAssetsRoot(), '../../../../Desktop/victim')
  → C:\Users\x\Desktop\victim
```

恶意内容包（或用户配置的 GitHub 仓库）可把 PDF 写到任意目录。
**修法**：`packId` 用 `/^[A-Za-z0-9._-]{1,80}$/` 校验（拒绝 `.`/`..`），并校验 `path.relative(contentAssetsRoot(), dest)` 不以 `..` 开头。

---

### S-4　SSRF 守卫可被 IPv4-mapped IPv6 十六进制形式绕过

`src/main/services/sourceLibraryService.ts:602-622`

```ts
const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(value);   // 只认点分写法
if (mapped !== null) return isPrivateIpv4(mapped[1] ?? '');
```

**实测**：

```
URL hostname: [::ffff:7f00:1]
stripped:     ::ffff:7f00:1
matches dotted regex? false
first segment: ''  → startsWith fc/fd? false
守卫结论: PUBLIC（不拦截）

[::ffff:a9fe:a9fe]（= 169.254.169.254）→ 守卫结论: PUBLIC（不拦截）
```

Node 的 WHATWG URL 会把 IPv4-mapped IPv6 归一化成十六进制形式，因此该形式**完全绕过守卫**。
另有 DNS rebinding TOCTOU：`lookup()` 检查后 `fetch` 会重新解析。

**修法**：把主机名规范化为 IPv6 字节数组后检查 `::ffff:0:0/96` 前缀；同时用自定义 `lookup` 固定已解析地址。

---

### S-5　CSV 导出未中和公式前缀 → Excel 打开时公式注入

`src/main/services/questionExport.ts:466-471`

```ts
function csvEscape(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;      // ← 以 = + - @ 开头的单元格原样输出
}
```

题干 / 选项 / 解析 / 来源 / 标签中以 `=`、`+`、`-`、`@`、Tab、CR 开头的值，在 Excel/WPS 打开时会作为公式执行
（`=HYPERLINK(...)`、DDE）。攻击者可通过导入向导投毒或恶意内容包控制题干。
**现有测试无任何公式前缀用例**（`questionExport.test.ts` / `csv.test.ts`）。

**修法**：导出时对首个非空白字符为 `= + - @ \t \r` 的单元格加前缀 `'` 并加引号；导入端剥掉该前缀以保持往返一致。

---

### S-6　恢复备份 / 内容包重建后，SQLite 与桌面 `user-data` 真源脱节 → 旧缓存反向覆盖新数据

`src/main/ipc/handlers/settingsHandlers.ts:127-132`

```ts
const restored = restoreDatabaseFromFile(ctx, backupPath);
if (restored.restored) {
  // 恢复的是 SQLite 缓存，不代表 user-data 真源也跟着回退。
  // 清掉版本标记，下一次启动/关闭会检测到 JSON 更新，拒绝用旧缓存覆盖。
  getDb().raw.prepare("DELETE FROM data_meta WHERE key = 'userdata.rev'").run();
}
```

配合 `userDataService.ts:1150-1178` 的守卫：

```ts
const dbRev = readDataRevision(ctx);            // 被删 → 0
const manifestHasMore = …(existingCounts['sessions'] ?? 0) > dbCounts.sessions || …;
const manifestIsNewer = existingManifest !== null &&
  (dbRev === 0 || existingManifest.updatedAt > dbRev) && manifestHasMore;
if (!options.allowEmpty && manifestIsNewer) { throw new Error('user-data 比当前数据库更新…'); }
```

→ 恢复的库若**行数 ≥ JSON manifest**（用户恢复的是较新的备份、之后又在新会话里改了笔记/删了记录），
`manifestHasMore` 为 false → 守卫不触发 → **下一次防抖导出或关闭时，旧 SQLite 覆盖更新的 user-data**。
内容包恢复流程（`contentPackService.importOrRecoverFromPackDirectoryUnlocked`）同样不重置 `userdata.rev`。

**修法**：恢复后强制进入「冲突待确认」状态，让用户显式选择「用 JSON 覆盖」或「用恢复的库覆盖」，在此之前禁止自动导出。

---

### S-7　恢复流程的安全副本丢失 WAL + 替换非原子

`src/main/services/dbRestore.ts:222-249`

```ts
closeDb();
if (existsSync(currentPath)) { copyFileSync(currentPath, safetyPath); safetyCopyCreated = true; }
rmSync(walPath,  { force: true });
rmSync(shmPath,  { force: true });
copyFileSync(stagingPath, currentPath);     // ← 非原子替换，且安全副本不含 -wal
```

1. 安全副本只 `copyFileSync` 主库文件，**未包含 `-wal`** → 回滚副本丢失已提交但仍在 WAL 里的数据；随后 `rmSync(walPath)` 直接丢弃。
2. 用 `copyFileSync` 而非原子 `renameSync` → 进程在替换中途被杀会留下截断的 DB，且 WAL 已被删。
3. `closeDb()` 在 `try` 之外，异常时会留下 `context` 非空。
4. `*.before-restore-*` 安全副本**启动时不会自动恢复**（只在那次调用的 catch 里用）。

**修法**：替换前 `wal_checkpoint(TRUNCATE)` 或用 `VACUUM INTO safetyPath`；改用 `renameSync` 原子替换并 fsync；安全副本保留到下次启动成功。

---

### S-8　`source:setRoot` 接受任意目录 + `json_path` 事后不复检包含关系

`sourceLibraryService.ts:212-224`（接受任意含 `catalog.json` 的目录）、`:1881`（`path.join(root, indexRow.json_path)` 无包含性复检）。
索引表只由应用写入，实际可利用性低，但属纵深防御缺口。

---

### S-9　`AssetStore.loadIndex` 信任 `index.json` 里的 `entry.file` → 任意本地文件读取

`sourceLibraryService.ts:788-806`

```ts
for (const entry of list) {
  if (!existsSync(path.join(dir, entry.file))) continue;
  this.byUrl.set(entry.url, { ...entry, dir: writable ? this.dir : dir });
}
// dataUri(): readFileSync(path.join(entry.dir, entry.file))
```

`entry.file` 未校验 `..` 或绝对路径 → 被篡改的 `index.json` 可把任意本地文件 base64 嵌入题目。

---

### S-10　导入资源耗尽（OOM）风险

`questionHandlers.ts:47-50`：`MAX_IMPORT_FILE_BYTES = 256MB`、`MAX_IMPORT_ROWS = 500_000`，
但 `readFileSync` + `JSON.parse` 在主进程内联执行 → 256MB JSON 可膨胀到 1–2GB 堆，**OOM 不可被 `uncaughtException` 捕获**（进程直接死）。
内容包分片无单片字节上限。

---

### S-11　日志与被跟踪的日志文件

- 62 处 `console.*` 中**未发现任何真实密钥/token/完整个人数据**（AI Key 只经 `safeStorage` 加密，渲染层只拿到 `hasKey`）；
  `app_kv` 导出已排除 `/(token|secret|api[._-]?key|password|…)/i`。
- 但错误对象与路径会进 stdout，`.cache/**` 已有 **205 个 `.log` 被 Git 跟踪**（`.gitignore` 写了 `*.log` 但对已跟踪文件无效）。
- `GONGKAO_DEBUG_PORT` 会开启 `remote-debugging-port` + `remote-allow-origins: *`，任何本机进程可接管渲染层（该 IPC 权限完整）→ 建议仅在 `!app.isPackaged` 时允许。

---

### 安全侧已核实「干净」的部分（不必重复排查）

- **SQL 注入：无。** 所有 SQL 拼接均为常量片段 / `?` 占位符生成器 / `Math.floor` 后的数字；`ORDER BY` 全部来自常量映射表（`SORTS` 等）。
- **Markdown XSS：无。** `react-markdown` **未用 `rehype-raw`**，全渲染层无 `dangerouslySetInnerHTML`。
- **zip-slip：不适用。** `jszip` 仅用于导出，条目名已清洗（`notesService.ts:220`）。
- **Electron 边界：扎实。** `contextIsolation:true`、`nodeIntegration:false`、`webviewTag:false`、preload 仅暴露白名单 `invoke/on`、每通道 Zod、每 handler 校验 sender、`will-navigate` 白名单、`setWindowOpenHandler` 一律 deny 仅 http(s) 走系统浏览器、CSP 存在、`resolvePaperPdf` 包含性校验完整。
- **未发现真实凭据泄漏。**

---

## 4. P1 — 功能缺口（实现了但用户点不到）

### F-1　11 个后端已实现的 IPC 通道，渲染层零入口（功能白做）

**差集脚本实测**（`contract.ts` 103 通道 vs 渲染层 92 invoke + 5 onEvent）：

```
契约里有、渲染层从不调用（且主进程全部已实现）：
  tag:create              session:start         analytics:knowledgeCounts
  drill:generate          drill:list            drill:get
  drill:updateStatus      drill:delete          drill:start
  notes:export            notes:exportAll
```

- `drill:*` 6 个 = **「专题练习 + AI 优化选题」整套**
- `notes:export*` 2 个 = **笔记单篇 / ZIP 批量导出**
- `analytics:knowledgeCounts` = **错题本 / 收藏 / 笔记的知识树统计**

三份文档（README:175、项目现状总览.md:157、公考应用.txt:410/426）都把它们当已交付能力宣传。
`drill:updateStatus` 渲染层 0 次调用 → `DRILL_STATUSES` 里的 `'completed'` **永远到不了**。

---

### F-2　4 个组件从未被挂载 → 3 个功能区完全不可达

```
ORPHAN  BankTabs          （题目管理 / 地区题库 页签）
ORPHAN  ContentPackPanel  （内容包导入卡片）
ORPHAN  ContentRepoPanel  （GitHub 私有仓库卡片）
ORPHAN  KnowledgeTree     （288 行知识点树）
```

**路由可达性实测（含 ReportTabs）**：

| 路由 | 状态 |
|---|---|
| `/drills`（专题练习，520 行） | ❌ **零入口** |
| `/questions`（题目管理，887 行） | ⚠️ 仅被孤儿 `BankTabs` 引用 → 实际不可达 |
| `/source-library`（地区题库，610 行） | ⚠️ 同上 |
| `/essay/:questionId`（申论作答，505 行） | ❌ 唯一入口在 `/questions` 详情抽屉 → **实际不可达** |

**连带后果**：

1. `ImportWizard`（CSV/JSON 导入向导）**用户完全打不开**。
2. `content:repoConfigSet` 只由孤儿 `ContentRepoPanel` 调用，而后端要求 `userData/content-repo.json` 存在才读 →
   **该配置永远无法通过界面创建**。
3. **整个申论作答能力（材料高亮 / 版本快照 / diff / AI 四维评估 / 字数统计）用户用不了** ——
   而做题页 `PracticePage.tsx:838` 的提示文案还写着「可前往申论页使用材料标注与 AI 评估」，指向一个死链。
4. `ContentPackPanel` 的「启动时自动导入内置题库」开关是**假开关**：
   `KV_KEY_AUTO_IMPORT_BUNDLED` 在 `src/main` 里 **0 处读取**，但界面会提示「已开启（下次启动生效）」。

**修法**：挂 `BankTabs` 到 `/questions` + `/source-library`；把 `ContentPackPanel` + `ContentRepoPanel` 挂到设置页；给 `/drills` 和 `/essay/:questionId` 加入口 —— **一次接线恢复 4 个功能区**。

---

### F-3　TipTap 富文本笔记完全没实现（但文档与依赖都在宣称）

- `README.md:5` 技术栈写「+ TipTap」；`项目现状总览.md:163` 写「Markdown / TipTap 双模式」；
  `公考应用.txt:437` 写「Markdown + TipTap 双模式」并标注「✅ 已实现」。
- 实测：`src/renderer` 下 **0 个 `@tiptap/*` import**、0 个 `useEditor`。
- `notes.content_json` 列**全链路齐备**（schema / client DDL / contract / schemas / notesService / userDataService 导出导入），
  **但渲染层 0 处写入**（`grep contentJson src/renderer` → No matches found）→ 该列永远是 NULL。
- `package.json` 里 `@tiptap/pm`、`@tiptap/react`、`@tiptap/starter-kit` 三个直接依赖**零引用**；
  `global.css:46-94` 还有 49 行 `.tiptap` 样式。
- 实际编辑只有纯 `<textarea>` + Markdown 预览（`NoteEditorPopover.tsx:161/164`、`QuestionNoteInline.tsx:199`）。

---

### F-4　分析页两张卡片无视时间筛选（旁边 7 天、这里是全量）

```tsx
// src/renderer/src/routes/AnalysisPage.tsx:137-142
invoke('analytics:moduleSummary', { days }),      // ✅ 带 days
invoke('analytics:errorDistribution', { days, scope }),
invoke('analytics:subModuleHeatmap', { days }),
invoke('analytics:radar', { days }),
invoke('analytics:moduleGaps', {}),                // ❌ 无 days
invoke('analytics:scoreTrend', { limit: 100 }),    // ❌ 无 days
```

后端 `moduleGoalGaps` / `scoreTrend` 的 SQL 里也确实没有 `answered_at` 谓词 → **改前端不够，要改后端**。

---

### F-5　`subModuleCounts` 被组卷引擎整个忽略（两条组卷路径行为不一致）

**运行时已复现**

- `shared/types.ts:505` 声明「模块内子模块目标题量」，两个渲染器都传了；
- 但 `paperComposer.ts` **grep 0 命中** —— 只用了 40% 上限 `MAX_SUB_MODULE_RATIO`（`:145`）；
- **源 JSON 组卷路径**（`sourceLibraryService.ts:3137`）**是支持的** → 同一份输入，两条路径结果不同。

**运行时实测**（期望 S1=2 / S2=4）：

```
B1 questionIds: ["s2-5","s1-13","s2-16","s1-14","s2-7","s1-19"]
B1 期望 S1=2 S2=4，实际 S1=3 S2=3
B1 warnings: []
```

---

### F-6　「AI 优化专题选题」名不副实（两个缺陷叠加）

**A-1 输入的「薄弱知识点」其实是模块名**

```ts
// src/main/services/drillService.ts:168-171
const summaries = moduleSummary(ctx, undefined);
const weakSubs = weaknessInputs(summaries)
  .filter((w) => w.module === input.targetModule)
  .map((w) => w.module);          // ← weaknessInputs 没有 subModule 字段
```

`weaknessInputs` 返回类型实测为 `{ module, accuracy, avgTimeSeconds }`，**没有 subModule** → 最多剩一行 →
提示词里「薄弱知识点：verbal」。而候选题是按 `subModule` 标识的 → **AI 拿不到真实知识点**。

**A-2 AI 的候选池就是规则已选出的那批题**

```ts
// drillService.ts:157-162
const { drill: ruleDrill, warnings } = generateDrill(ctx, input, { persist: false });
const pool = ctx.orm.select().from(questions)
  .where(inArray(questions.id, ruleDrill.questionIds.length > 0 ? ruleDrill.questionIds : ['']))
```

提示词却要求「请从中选择最适合针对性训练的 10–20 题」→ **AI 只能重排/删减，看不到被规则淘汰的更好候选**。

---

### F-7　三个「存了但没人用」的字段

| 字段 | 状态 |
|---|---|
| `targetScore`（目标总分） | `goalService.ts` 仅出现于读/写/默认值（L30/37/52/64），**无任何计算引用**。界面却展示「目标总分 70」（`AnalysisPage.tsx:511`），用户永远看不到是否达成 |
| `examDate`（考试日期） | 同上；且设置页**无日期控件**，代码自己注释「examDate 界面暂未编辑」（`SettingsPage.tsx:149`） |
| `selfAssessmentScore`（自评分） | `EssayPage.tsx` 5 处调用（133/218/248/264/325）**全部传 `undefined`** → `essay_drafts.self_assessment_score` 永远 NULL，无自评入口 |

---

### F-8　`moduleGoalGaps` 为 5 个申论模块伪造目标数据

```ts
// src/main/services/goalService.ts:107-113
return EXAM_MODULES.map((module) => {          // 6 行测 + 5 申论
  const targetAccuracy = goal.moduleTargets[module] ?? DEFAULT_MODULE_TARGETS[module] ?? 0.65;
```

申论无 `DEFAULT_MODULE_TARGETS` 条目 → 回落 `0.65`；申论不自动判分 → `myAccuracy = 0`
→ service 返回「申论·文章写作：目标 65% / 我的 0% / 差距 65%」共 5 行**假数据**。
当前渲染层恰好过滤掉了（`AnalysisPage.tsx:261-266`），所以界面没错 —— **但 service 在输出假数据，任何新消费者都会中招**。

---

### F-9　延期判分的真题卷可能算出 0 分

```ts
// src/main/services/scoring.ts:409-419
const graded = answer?.isCorrect !== null && answer?.isCorrect !== undefined;  // 算了
const correct = answer?.isCorrect === 1;
if (!isSubjective) { objectiveMax += maxScore; if (correct) objectiveEarned += maxScore; }
// :442-443
const percent = objectiveMax > 0 ? round((objectiveEarned / objectiveMax) * 100) : null;
```

`is_correct` 可空。`gradingMode='deferred'` 的真题卷在统一判分前全是 `NULL` → 分母含全部未判分题、分子为 0 → **percent = 0**。
`gradedQuestions` 算出来了却没参与算百分比，也没有任何渲染层读它。

---

### F-10　base64 图片被原样写进桌面个人数据 JSON

`personalDataService.ts:328-329` 直接 `SELECT q.stem, q.explanation`，**无任何 `data:image` 剥离**
（我 grep：`personalDataService.ts` 与 `userDataService.ts` 各 0 处）。
实测内容包 `fenbi-real-papers/shard-0001.json`：**1000 题里 306 题含 `data:image`**，平均 27.6 KB/题。
这些 base64 会被原样写进用户桌面 `gongkao-xiaojiu/user-data/` 下的 `行测/*.json`、`错题/*.json`、`笔记/*.json` ——
**而这正是应用提示「复制到另一台机器」的那个目录**。

---

### F-11　内容包导入不原子：单套卷出错会回滚全包

`contentPackService.ts:1148-1151`：分片各自提交；随后 `importPackPapers` 对**所有**试卷开一个事务。
一套卷不匹配（`:991/994` 抛错）→ **申论 1,652 套全滚**，而前面分片写进去的题目行**仍留在库里**。

---

### F-12　最大的导入路径用的是同步版（界面会卡）

`importer.ts:437-453` 专门写了异步版 `executeImportAsync`（注释：「每批之间让出事件循环，手动大文件导入不阻塞界面」），
但内容包导入（`contentPackService.ts:1148`）与地区源导入（`sourceLibraryService.ts:1346-1360`）调的却是**同步** `executeImport`。

---

### F-13　申论组卷忽略年份 / 地区 / 难度全部筛选

`composeShenlunSourceQuestions`（`sourceLibraryService.ts:2768-2857`）里 `config.yearFrom`、`config.regions`、
`config.difficultyMin/Max`、`config.excludeRecentDays` **全部声明了但一次都没引用**；
行测路径（`:3308-3314`）全都实现了 → 用户选「近 5 年 + 某省 + 难度 3」做申论卷，**筛选被静默忽略**。

---

### F-14　专题题库恒为 0，`/drills` 即便手动输入也是空页

- 专题题口径 = **不属于任何历年试卷**的题（`analytics.ts:360` 的 `TOPIC_QUESTION_SQL`）
- 内容包导入的题都会写 `paper_questions`（`contentPackService.ts:972`）→ 全部成为「历年试卷题」
- 专项题库当前 **0 题** → `DrillsPage.tsx:326` 的空态文案直接写死「专题题库暂无题目」

→ **整个专题练习功能（含 6 个 IPC 通道 + 520 行页面）目前是一个永久空壳。**

---

### F-15　笔记筛选缺模块 / 时间维度（规格要求）

`公考应用.txt:438` 要求「列表按**模块 / 时间 / 关键词**筛选」。
实测 `notesService.ts:30-67` 的 `listNotes` 只支持 `targetType` / `questionId` / `keyword`；
`QuestionReviewList.tsx` 只有关键词框 → **模块与时间筛选不存在**。

---

### F-16　笔记全文检索丢弃相关度排序

```ts
// notesService.ts:54 —— rank 只用来取 id 集合
`SELECT note_id FROM notes_fts WHERE notes_fts MATCH ? ORDER BY rank`
// notesService.ts:83 —— 最终排序完全丢弃 rank
.orderBy(sql`updated_at DESC`)
```

→ 全文检索实际按「最近更新」返回，**不是相关度**。

---

### F-17　AI 集成缺少成本控制 / 取消 / 缓存（会持续计费）

- 请求体只有 `{ model, messages, temperature: 0.3, stream: false }`（`aiService.ts:333-338`）
- **`max_tokens` / `max_completion_tokens` / `usage` / `prompt_tokens` / `total_tokens` 在 `src/` 中 grep = 0 命中** → 无输出长度上限、无用量读取
- `inflight` map 在 promise settle 后立即 `delete` → **无内容寻址缓存**，点「重新生成」必重新计费
- 提示词最长 20,000 字符（`aiService.ts:650`）→ 成本无上界
- 无 `ai:cancel` 通道；主进程 fetch 只能等 30s 超时
- `ai_analyses` / `essay_drafts` 无保留策略（grep `DELETE FROM ai_analyses` / `DELETE FROM essay_drafts` = 0 命中）→ 每次调用永久存一份完整 markdown

**准确评价**：AI **请求链路本身扎实**（真 fetch、类型守卫解析、AbortController 超时、并发闸门、in-flight 指纹去重、`data:image` 脱敏、按 provider/origin 隔离密钥、优雅降级 `ok:false`、LLM 返回 id 与候选池求交）；
**但成本、取消、缓存、密钥保密回退四类完全缺失** → 应定性为「功能可用但无护栏」，而非「完整」。

---

### F-18　AI 重试无退避、且重试不可重试的错误

`aiService.ts:369-377`：只有 401 短路；模型名写错（400）、URL 写错（404）会白等 2 × 30s；429/5xx 也无退避。

---

### F-19　其余 P2 功能缺口（摘录）

| 问题 | 位置 |
|---|---|
| 申论「草稿纸 / 作答」两 Tab **共用同一个 `draftText` 与同一个 textarea**，只有 placeholder 不同 | `EssayPage.tsx:416-428` |
| 申论材料**段落折叠未实现**（文档 `项目现状总览.md:167`、`公考应用.txt:445` 都写有） | `EssayPage.tsx:25-89` |
| 申论草稿版本**无上限**：2 秒 debounce 每次插新行，无清理逻辑，`listDraftMetas` 无 LIMIT | `essayService.ts:41-51` |
| `CustomPracticeDialog` 的「地区筛选」是**安慰剂**：无地区列表，`regionMode` 在 `HomePage` 从未被读 | `CustomPracticeDialog.tsx:216-249` |
| `CustomPracticeSettings` 7 个字段中 `mode`、`regionMode` 写入后从不读取 | 同上 / `HomePage.tsx:139-165` |
| `QuestionBankPage` 的 `subModule` 筛选字段全链路齐备但**无任何控件能设置它**；`hasFilters` 却把它算进去 | `QuestionBankPage.tsx:33-45/330-339` |
| 题库管理缺 `year` / `hasImages` 筛选入口（后端 `questionService.ts:149-151` 已支持） | `QuestionBankPage.tsx:431-483` |
| `adaptive`（自适应练习）模式在 `shared/types.ts:78-84` 保留枚举，组卷引擎**无实现**，UI 也排除在外 | `paperComposer.ts`（0 命中） |
| 热力图**无 tags 维度**（规格 `公考应用.txt:384` 要求 sub_module / tags 聚合） | `analytics.ts:337-350` |
| 快捷键硬编码，无配置化、无输入法冲突提示 | `PracticePage.tsx:1530` |
| 无焦点管理 / focus trap / 完整键盘导航 | 全局 |
| 无 i18n 框架，全量文案硬编码中文 | 全局 |
| 硬编码题量：「1,652 套申论卷」「全部 7,474 套 JSON」与同文件里的真实计数自相矛盾 | `PapersPage.tsx:807`、`ComposeDialog.tsx:313` |
| `prose-sm` 类**完全不生效**（Tailwind typography 插件未安装，`plugins: []`）→ AI 诊断报告渲染成无排版纯文本 | `AnalysisPage.tsx:953`、`tailwind.config.js` |
| 顶栏搜索是 `hidden sm:block` → 窄窗口下全局搜索整个消失 | `App.tsx:209` |
| 顶栏搜索注释写「全局试题搜索」，实际只匹配**试卷名**（`p.source.includes(k)`），永远搜不到题干 | `App.tsx:158/187`、`PapersPage.tsx:455` |
| `stats_snapshots` 累计值不可逆（删会话不回溯），删除确认文案**未提示** | `IMPROVEMENTS.md:31`、`HistoryPage.tsx:71` |
| 考点目录仍是卡片版式（规格建议统一为「树 + 筛选」） | `CatalogPage.tsx:494-501` |
| 剪贴板写入失败被吞，但界面照样提示「已复制到剪贴板」 | `AnalysisPage.tsx:918-922` |
| 自定义刷题设置持久化失败被吞 → 界面显示已保存，重启后静默回退 | `HomePage.tsx:337-344` |
| `setError` 在 `useState` 声明前 22 行被使用（TDZ 隐患） | `SettingsPage.tsx:63` vs `:85` |
| 错题训练「保留/移出」弹窗 20 秒自动关闭 = 静默取消 = 静默「保留」，且本场不再询问 | `PracticePage.tsx:1650-1669` |
| 笔记保存进行中点关闭**无任何反馈**（直接 return） | `NoteEditorPopover.tsx:105-118` |
| `DraftPad` 的 Ctrl+Z/Y 监听器**每次渲染都重挂** | `DraftPad.tsx:330-344` |
| 笔记卸载时 flush 用「实时 render ref 的值 + 旧闭包的 questionId」→ 题号切换时可能写错题 | `QuestionNoteInline.tsx:177-186` |
| `DrillsPage` 的 `message` 状态只被 `setMessage(null)` 写过 → 成功提示条**永不出现** | `DrillsPage.tsx:53/201/284` |
| `window.alert` 仍有 4 处（`window.confirm` 已全面替换） | `RecoveryPage.tsx:91/117` 等 |

---

## 5. P1 — 验证体系存在「虚假信心」

### V-1　`verify:ui`（25/25）从未启动 Electron，全部跑在假 IPC 上

`tools/verify-behaviors.mjs:56-67`

```js
const previewSrc = readFileSync(join(__dirname, 'preview-ui.mjs'), 'utf-8');
const mockMatch = previewSrc.match(/const MOCK = `([\s\S]*?)`;\r?\n/);
const MOCK = mockMatch[1];
const browser = await chromium.launch({ channel: 'msedge', headless: true });
await page.addInitScript(MOCK);        // ← 注入假的 window.api
```

假数据证据：`preview-ui.mjs:198-200`（`essay:getHighlights` 固定高亮）、`:219-230`（AI 诊断/讲解固定 markdown）、
`:241-242`（`source:library` 硬编码 `totalPapers: 768`）。

### V-2　`verify:all-buttons`（ALL PASS）是 mock 点击扫描，点击失败仍计为已覆盖

`tools/verify-all-buttons.mjs:523`（点击前就标记已覆盖）、`:443-449`（`'failed'` 返回但**从不断言**）、
`:618-623`（`console.error` 只打印，**不进失败条件**）、`:339`（未知 IPC 通道静默返回 `{}`）

### V-3　`verify-live-app`（44/44）里导入向导那条走的是脚本自己承认「恒走降级分支」的路径

`tools/verify-live-app.mjs:166-172`

```js
// 说明：该成功分支当前因 contextBridge 暴露的 window.api 不可写而不可达
// （patch.ok 恒 false，脚本实际走降级分支），此处保留以便将来注入策略变化后仍可用。
```

`run()` 把它算作 PASS → 真正的「预览 → 执行 → 结果」UI 路径从未被执行过。

另：`:418` `if (!importing) return '无需导入或已完成，跳过导入中点击验证';` → 导入已完成时该用例**什么都没测**。

### V-4　备份 / 恢复只有「按钮存在」覆盖，从未真的执行

`tools/verify-live-app.mjs:1593-1601`

```js
const backup  = await page.getByRole('button', { name: /备份数据库/ }).count();
const restore = await page.getByRole('button', { name: /从备份恢复/ }).count();
assert(backup > 0 && restore > 0, …);
return '备份数据库与从备份恢复按钮均存在';
```

`tools/verify-behaviors.mjs:497-502` 同样只测「入口」。
→ **一个 P0 级数据丢失功能只有 UI 存在性覆盖**。

### V-5　打包验证从不安装、不启动

- `verify-package.mjs:123-177`：只解包 + 跑 `exe --version` + grep 标记字符串 → 主进程全坏也可能通过
- `verify-packaged-main.mjs:63-69`：解包失败会**静默回退**到 `release/win-unpacked`（可能是陈旧的），仍打印 21/21
- `verify-live-app` 默认测 dev 的 `out/`，**从不在真实窗口里启动打包后的 exe**（`package.json` 的 `verify:live` 未传 `--exe`）

### V-6　其余验证体系问题

| 问题 | 位置 |
|---|---|
| `verify-recovery.mjs:224` 有一条写死 `true` 的空检查；`:329-330` 取消场景收集了 pageerror 却不断言 | 同左 |
| `verify-source-library.mjs:222-228` 把「解析有空缺」降级为 `warn()`，退出码仍 0 | 同左 |
| `verify-content-pack.mjs:116-127` 只查 `correctAnswer` 是否 `undefined/null`，**空字符串、空数组、错误形状全放过**；`explanation` 完全不校验；`:148` 错误累积到 20 条就 break | 同左 |
| `verify-images.mjs:53` 缺失分片直接 skip；只识别一种 Markdown 图片语法；WebP 只校验 `"RIFF"` 不校验 `"WEBP"` | 同左 |
| `verify-all-buttons.mjs:503` 扫描预算 220/1200 耗尽也不报；`:560` 只测前 10 个选项；`:514` 禁用控件直接跳过 | 同左 |
| 硬编码总数：`verify-live-app.mjs:1694` 断言 7474；`verify-packaged-main.mjs:433-445` 硬编码 3491/5943/9434；mock 版本号 `0.7.0` / `0.2.0` 与 `package.json` 的 0.7.3 不符 | 同左 |
| `verify-splitter.mjs:136` 断言复位宽度 42%，而 `verify-behaviors.mjs:153` 断言 52% —— **两个脚本互相矛盾**，且前者未接入 `verify:all` | 同左 |
| `verify-highlight.mjs` / `verify-splitter.mjs` / `verify-answer-pdfs.mjs` **未接入 `verify:all`** | `package.json` |

### V-7　数据管线的静默截断（exit 0 但没做完）

| 脚本 | 问题 |
|---|---|
| `fenbi-category-download.mjs:42,369-393` | `MAX_ROUNDS = 8`，跑完仍有未下载卷 → **只 `console.warn`，exit 0** |
| `fenbi-shenlun-import.mjs:281-301` | 缺 JSON / 解析失败 / 空题 → 跳过并写报告，**全文件无 `process.exit(1)`** |
| `fenbi-enumerate.mjs:64-76` | `out.length` 从不与 `total` 比对 → 少拿的卷永远不入队，`fenbi-update` 报「已是最新」 |
| `fenbi-update.mjs:45,820-828` | `--limit N` 只更一部分仍报「更新完成」exit 0；`--fast` 跳过本地 JSON 校验 |
| `fenbi-shenlun-enumerate.mjs:37` | 硬上限 `page < 50`（最多 5,000/标签），只打印 `got/total` 不失败 |

### V-8　工程卫生 / IP 风险（tools 侧）

| # | 问题 | 实测 |
|---|---|---|
| 1 | **`tools/fenbi-ref/`：105.2 MB 粉笔专有客户端留在工作树**（`app-64.7z` 103 MB + 解包 `app.asar` 3.7 MB + 品牌图标） | `git ls-files tools/fenbi-ref` = **0**（已被 `.gitignore` 忽略），但**项目文件夹被压缩/同步/转交时就会外泄**，MIT 不覆盖它 |
| 2 | `tools/7zip/` 同样未跟踪（7.6 MB，109 文件） | `git ls-files tools/7zip` = **0** |
| 3 | **`.cache/` 已被跟踪 9,273 个文件**（尽管 `.gitignore` 写了 `.cache/`），含 **205 个 `.log`**、原始登录态 API 转储（`fenbi-auth-solutions.raw.txt` 317 KB）、抽取的粉笔前端 JS（`fenbi-js/main.js` 1.5 MB） | 我 grep 过：**未发现真实 cookie/token**，但付费/登录门控内容与第三方代码进了 Git 历史 |
| 4 | `启动公考小究.cmd` 无条件传 `--no-sandbox --disable-gpu`，且仍提示旧版 `0.6.0` 安装包名 | 实测第 19 行、第 14 行 |
| 5 | `拉取题库.cmd` 是 UTF-8 **无 BOM** + **纯 LF**（含中文）；`一键更新粉笔题库.cmd` 也是纯 LF | 实测：`拉取题库.cmd` LF=31 CRLF=0 BOM=False；`启动公考小究.cmd` 是 CRLF=19（正常） |
| 6 | `native-setup.mjs` 用 `prebuild-install` 从 GitHub 下载 `better-sqlite3` 二进制，**无 checksum**；离线 `npm install` 靠 `--soft` 静默通过 | `native-setup.mjs:117-143,169-190` |
| 7 | `build-content-pack.mjs` 原子提交（这点做得好），但 `createdAt` 与版本号用墙钟时间 → **不可字节复现**；且只查 `correctAnswer` 是否 `undefined/null` | `build-content-pack.mjs:103-114,213-215,307-337` |
| 8 | **无 CI、无确定性重建命令**；`verify:all` 是本地 `&&` 链，且**不含 typecheck / lint / test** | `package.json` |

---

## 6. P2 / P3 — 健壮性与一致性（摘录）

| # | 问题 | 位置 |
|---|---|---|
| 1 | 错题**计数**含申论，错题**题池**排除申论 → 首页显示 N 道但抽得到的是子集 | `analytics.ts:408` vs `sessionService.ts:893` |
| 2 | `getSessionSummary` 返回缓存的 `answered_count` 列而非实时计数 | `sessionService.ts:694-721` |
| 3 | `method` 标签是单一全局值，混合计分口径的场次会被误标 | `scoring.ts:408/444-459` |
| 4 | `rawMax` 硬编码 100 → 2 题的场次显示「44.4 / 100 分」 | `scoring.ts:440/466` |
| 5 | 多选/填空**无部分分**；粉笔 type=2「不定项」**860 道真实题**被折叠成 `multiple_choice` → 选对子集判错 | `grade.ts:97-120`、`sourceLibraryService.ts:974` |
| 6 | `true_false` 分支在答案无法归一化时返回 `false`（判错）而非 `null`（未判分） | `grade.ts:105` |
| 7 | `normalizeChoiceAnswer` 不去重 → `['A','A','B']` 变成不可能答对（`questionExport.ts:281` 却去重了，两路径不一致） | `grade.ts:127-130` |
| 8 | `difficultyMax` 上限 5，但 **2,192/7,474 套** catalog 难度 > 5；`ceil(v*5/8)` 把 6/7/8 压成同一个 5 | `sourceLibraryService.ts:926-930`、`schemas.ts:181` |
| 9 | `broadSubModule` 正则匹配不到真实考点名 → 图形推理/类比推理被归成「逻辑判断」；言语子类全落进兜底「片段阅读」 | `sourceLibraryService.ts:3096-3120` |
| 10 | 申论资产缓存 `题库/.build/shenlun-assets/`（**5,733 条**）**代码里从未被引用** → 5,733 张图全部重复下载 | `sourceLibraryService.ts:783-786` |
| 11 | 一张图 URL 失败 → 整卷 140 题导入失败（**45,554 个 URL 是易失的 LaTeX `formulas?latex=`**） | `sourceLibraryService.ts:828-846/1062` |
| 12 | `refreshSourceIndex` 同步解析 7,651 个文件（约 1.95 GB）在一个事务里 → 主进程秒级冻结（用户可见路径） | `sourceLibraryService.ts:1522-1568` |
| 13 | `AssetStore` 每次构造做 **61,815 次 `existsSync`** | `sourceLibraryService.ts:788-805` |
| 14 | `buildSingleDto`（修复路径）与 `buildPaperDtos`（导入路径）算 `subModule` 不一致（trim/兜底 vs `??`）→ 修复会静默改写分类 | `sourceLibraryService.ts:1080-1081` vs `:1752` |
| 15 | `getSourceLibraryOverview.importedPapers` 与 `getSourceLibraryStats.importedPapers` 口径不一致，界面两个数都显示 | `sourceLibraryService.ts:465-466` vs `:511` |
| 16 | `setSourceRoot` 拒绝 `resolveSourceRoot` 认得的当前布局（`历年试卷/题库/行测/catalog.json` 两级） | `sourceLibraryService.ts:119-124` vs `:212` |
| 17 | `mergeDuplicates` 迁移 `paper_questions` 用 `INSERT OR IGNORE` → 吞掉主键冲突，卷面题号出现断号，`papers.question_count` 不更新 | `questionService.ts:911-919` |
| 18 | `executeImport` 抛错时不执行 `finalizeImportRun` → 永久留下 `finished_at = NULL` 的幽灵批次行 | `importer.ts:421-435` |
| 19 | 取消只在分片边界检查；`cancelRequested` 是全局单个布尔量；地区源导入**完全没有取消通道**（只能关窗口，且错误被吞 → 后台跑完） | `contentPackService.ts:57-72/1122`、`sourceLibraryService.ts:1392-1503` |
| 20 | 增量导出失败时先写集合文件后写 manifest，无回滚 → 下次校验 sha256 不匹配 → **整个 user-data 拒绝导入** | `userDataService.ts:2425-2444` |
| 21 | 密钥排除正则**重复 4 份**（`userDataService.ts:847/1427/1942/2177`），改一处漏三处 → 密钥可能明文进桌面 JSON | 同左 |
| 22 | 桌面 JSON 原子写的回退用 `copyFileSync`（会先截断目标），注释却称「保留旧文件到最后一刻」 | `userDataService.ts:413-430`、`personalDataService.ts:287-314` |
| 23 | `pdfAvailable` **恒为 false**（两套 catalog、两份 manifest、磁盘上 0 个 PDF）→ `resolvePaperPdf` 五个分支全是死代码 | `sourceLibraryService.ts:423-424/2428-2481` |
| 24 | `importPackPaperById` / `listPackPapers` 已导出但**零调用**；`importPackPaperById` 报错文案有错字「内客包」 | `contentPackService.ts:1739/1758` |
| 25 | `register.ts:39-48` 的 `as HandlerMap` 断言**废掉了**文件注释宣称的「缺失通道编译期报错」保证（审计用 TS 复现验证：exit 0） | `ipc/register.ts` |
| 26 | `ATTEMPTED_SQL` 是 `GRADED_SQL` 的别名，但 v4/v8 迁移用**更旧**谓词回填 → 物化表内容取决于最后跑的是哪个迁移 | `db/sql.ts:51-54` vs `client.ts:522/703` |
| 27 | `moduleSummary` 用 `is_correct IS NOT NULL`、会话计数用 `RAW_ATTEMPTED_SQL` → 同一场次图表与答题卡数字不同 | `analytics.ts:169-178` vs `sessionService.ts:390` |
| 28 | 0 答题模块输出 `accuracy: 0, priority: 'low'`，与「真实 0% 模块」不可区分 | `analytics.ts:225-237` |
| 29 | `latestWrong`/`wrong_count` 排序**忽略 `wrong_book_overrides`** → 用户手动移出的题仍参与排序 | `analytics.ts:1074-1090` |
| 30 | `listSnapshots` **死代码**（grep 全仓 0 调用方） | `goalService.ts` |
| 31 | `stats_snapshots.module_vector` 写入但**无任何读取方**（grep = 0） | `schema.ts:509-513` |
| 32 | `loadQuestionsByIds` **死代码**（0 调用方） | `drillService.ts` |
| 33 | `drillService.generateDrill` 把**整张 questions 表读进内存**再在 JS 里过滤（与 `analytics.ts:159-160` 注释自己批评的反模式相同） | `drillService.ts:43-47` |
| 34 | `drillService` 的 `answerScope` 分支对 `question_latest_outcome` 做**无 WHERE 的全表扫描** | `drillService.ts:55-60` |
| 35 | 规则模式按**难度降序**排序（`b.row.difficulty - a.row.difficulty`），与文件注释「按薄弱知识点优先」及 AI 提示词「兼顾难度梯度」相反 | `drillService.ts:94` |
| 36 | 申论 `difficultyDistribution` 硬编码 `{easy:0,medium:0,hard:0}`；申论每题用时硬编码 `25*60` | `sourceLibraryService.ts:2925/2917` |
| 37 | `solutionAccessories` type 190（**1,098 处**）未处理，只消费了 181 | `sourceLibraryService.ts:1090-1095` |
| 38 | `sourcePoolCache` 不随 `setSourceRoot` 失效（`catalogCache`/`overviewCache` 都会） | `sourceLibraryService.ts:3059-3074` |
| 39 | `indexSinglePaper` 写 `INDEX_TIME_KEY` 但不写 `INDEX_COMPLETE_KEY` → 界面显示「索引建立时间」但索引其实没建完 | `sourceLibraryService.ts:1601` vs `:1566` |
| 40 | `importStaging.estimateRowsBytes` 漏算 `groupId/paperKey/fingerprintKey/dedupeKey/region/externalId` → 512MB 预算不是真的内存上限 | `importStaging.ts:53` |
| 41 | `ensureTags` 每个标签名一次 SELECT + 一次 INSERT（N+1） | `importer.ts` |
| 42 | `readDeletedQuestionKeys` 每 200 行批次重新解析整份 `questions.deleted` JSON | `importer.ts:257` |
| 43 | `scanDuplicates` 把整张 `questions` 表（id + stem）载入内存，50 万题无分页 | `importer.ts` |
| 44 | `makeKeepVariantFingerprint` 每次尝试做一次全表 SELECT，最多 1,000 次 | `importer.ts` |
| 45 | `dedupeKey` 未校验直接当 fingerprint 用 → 构造的导入文件可让十万题撞同一唯一索引 | `fingerprint.ts:31-33` |
| 46 | 墓碑只存一种键形态（`ext:` XOR `fp:`）→ 换 `externalId` 重新导入即复活；且**没有取消删除 / 清理路径** | `deletedQuestionsService.ts:27-33` |
| 47 | `app_kv` 损坏时 `catch { return new Set(); }` **静默禁用全部墓碑**，无日志 | `deletedQuestionsService.ts:16-24` |
| 48 | `importSessions` 复用导出 `recordId` → 主键冲突中止整次导入；已存在的会话行**不更新**（question_ids/计数保持陈旧） | `userDataService.ts:1843/1793-1826` |
| 49 | `goals` 与 `wrong-book-overrides` 分片写了却只按单文件读 → 集合一大，恢复时**静默丢失** | `userDataService.ts:1953/2109` vs `readCollectionItems:2064/2084/2129` |
| 50 | 空库「P0 防线」只检查 12 个集合中的 4 个（flags/settings/notes/questions/session）→ 只含 `drills.json`/`goals.json`/`tags.json` 的目录会被判成「无既有数据」→ **覆盖写空** | `userDataService.ts:234-248` |
| 51 | `paper_questions` 的卷面分区在恢复时全部塌陷到 section 0 | `userDataService.ts:1785-1788` |
| 52 | `UserDataExportOptions.allowEmpty` **无任何调用方** → 「用户确认过清空」的旁路根本不存在 | `userDataService.ts:173-176` |
| 53 | `UserDataReadyAction` 声明 `'exported'` 但无代码路径返回 | `userDataService.ts:201` |
| 54 | `studyMode` 是被永久忽略的入参（主进程 `console.warn` 后硬编码 `false`），却仍贯穿 `contract.ts` 5 处 / `schemas.ts` 5 处 | `sessionService.ts:140-144` |
| 55 | `content:cancel` 只在分片边界生效；`cancelledResult` 把取消报成 `stage: 'done'`（`CONTENT_PROGRESS_STAGES` 没有 `'cancelled'`） | `contentPackService.ts` |
| 56 | `contentLockHeld` 在操作仅是排队时就为 false → 用户能重复触发，静默排队 | `contentPackService.ts:103-118` |
| 57 | 笔记 FTS 索引写入**不在事务内** → 崩溃后笔记永久搜不到，且**无 FTS 重建路径** | `notesService.ts:156-171` |
| 58 | 笔记批量导出的 front-matter **未转义**（标题含换行或 `: ` 会产生非法 YAML）；单篇与批量导出**格式不一致** | `notesService.ts:225-234`、`contentHandlers.ts:298` |
| 59 | 笔记 FTS 分支的 `inArray(notes.id, ids)` **无上限**，可能超 SQLite 变量上限且该分支无 try/catch | `notesService.ts` |
| 60 | 申论草稿重新评估会**覆盖上次 `ai_feedback`**；而每个自动保存的版本行 `ai_feedback = NULL` → 历史 AI 反馈不可达 | `essayService.ts:119-125` |
| 61 | 材料高亮是字符偏移，**不校验材料是否已变** → 材料编辑后高亮静默错位；且 `getHighlights` 作为 getter 却**有写/删副作用** | `essayService.ts:135-145/167-201` |
| 62 | `htmlToMarkdown` 无差别剥标签 → `<script>` 内容保留 | `sourceLibraryService.ts:892` |
| 63 | `importStaging.evictExpired` 在插入**之前**跑 → 可能存到 `MAX_STAGED + 1`；`totalBytes` 无 `Math.max(0,…)` 夹取；UTF-16 少算 ×2 | `importStaging.ts:85/106-109/133-144` |
| 64 | `sourcePoolSampler` 的 `subModule` 字段声明但从不填充；回退扫描是 O(全题量) 且丢掉时间权重 | `sourcePoolSampler.ts:66-89/161-171` |
| 65 | `paperSources` 给用户导入的源合成 `id: ''` 的幽灵试卷 | `sourceLibraryService.ts:642-658` |
| 66 | `importNotes` 静默丢弃快照缺失的标记；`importSessions` 静默丢弃无法映射的答案（无计数器） | `userDataService.ts:1906-1910/1827-1830` |
| 67 | `safeName()` 冲突会让两个会话共用一个导出目录；陈旧 `user-data.staging-*` 目录从不清理 | `userDataService.ts:352-354/1182` |
| 68 | `chapters` JSON 损坏时**静默降级**为 `module_weights`，无告警；章节兜底游标按**会话顺序**而非卷面顺序推进 | `scoring.ts:104-123/340-387` |
| 69 | `shenlunOrder.indexOf` 对未知模块返回 -1 → 排到最前 | `sourceLibraryService.ts:2860` |
| 70 | `source_question_index` 无 `subject` 列（P0-1 的 schema 根因） | `schema.ts:447-462` |
| 71 | `dbRestore` 未校验 `user_version` 下限（旧备份在 `getDb()` 里迁移，且迁移前状态无备份） | `dbRestore.ts` |
| 72 | `getDb()` 未设 `busy_timeout`（默认 0 → 任何争用立即 `SQLITE_BUSY`）、未显式 `synchronous` | `client.ts:816-824` |

---

## 7. 工程与仓库卫生（本次实测）

### 7.1　`题库答案及解析/` 是 `题库/` 的逐字节完全副本（约 2.09 GB 纯浪费）

我按文件名+大小配对后逐个算 SHA-256：

```
行测：7,651 个文件 → 完全相同 7,651（differ=0）
申论：1,932 个文件 → 完全相同 1,932（differ=0）
合计：9,583 个文件 / 约 2.09 GB 字节级重复
```

且 **`src/` 里从未有任何代码读取这个目录**（唯一出现是 `sourceLibraryService.ts:127` 的一句注释）。
由 `tools/fenbi-answers-mirror.mjs`（镜像 JSON）+ `tools/fenbi-answers-pdf.mjs`（本应生成 PDF）产生，
但**两个目录下现在都是 0 个 PDF** —— 镜像脚本还在，PDF 已不产出。

### 7.2　`.gitignore` 与 Git 实际状态矛盾：13,155 个「该忽略」的文件被跟踪

`.gitignore` 明确写了 `.cache/`、`历年试卷/题库/申论/`、`历年试卷/题库答案及解析/申论/`，
但这些**早已被 `git add -f` 提交**，ignore 规则对已跟踪文件无效：

| 实际跟踪的「本应忽略」内容 | 数量 | 体积 |
|---|---|---|
| `.cache/fenbi-category/sheets/`（抓取中间产物） | 7,474 | — |
| `.cache/temp/node-compile-cache/`（**Node 编译缓存**） | 1,326 | — |
| `.cache/` 其余（217 个 `.log` 等） | 9,273 合计 | **74.9 MB** |
| `历年试卷/题库/申论/`（声明为「不入库」） | 1,933 | **135.2 MB** |
| `历年试卷/题库答案及解析/申论/`（声明为「不入库」） | 1,932 | — |
| `历年试卷/题库答案及解析/行测/`（**纯重复**） | 7,651 | 约 1.95 GB |

`.git` pack 已达 **1.77 GiB**（`git count-objects -vH`）。

### 7.3　渲染层 bundle 2.83 MB 未分包

`out/renderer/assets/index-*.js` = **2,835 KB** 单文件。`react-virtuoso` / `recharts` / `katex` / `tiptap`（未用）/
`react-markdown` 全部打进首屏。配合 `npm run package` 产出 590 MB 安装包。

### 7.4　文档数字大面积过期 / 互相矛盾

| 项 | 文档说法 | 实测 |
|---|---|---|
| IPC 通道 | 99（`项目现状总览.md:84`）/ 97（`公考应用.txt:55`） | **103** |
| 数据库表 | 19 张 + data_meta | **21 张** |
| 渲染路由 | 17 个 | **15 条 Route + 1 全屏练习路由** |
| 测试 | 45 文件/310 用例、428/60 文件、436/60 文件（三处互不一致） | **63 文件 / 428 通过** |
| schema 版本 | v13 | **v14** |
| 应用版本 | `项目现状总览.md:413` 写 v0.7.2 | **v0.7.3** |
| 应用图标 | `项目现状总览.md:412` 写「仍是占位图」 | 已接正式图标（`IMPROVEMENTS.md:27`） |
| `公考应用.txt` §A 快照 | v0.4.0 / 安装包 180.7 MB | v0.7.3 / **590.7 MB** |
| 申论空解析 | 「496 个题位」 | 内容包实测 **495 题**占位「（粉笔源数据未提供解析）」；行测 908,687 题中仅 **9 题**无解析 |

### 7.5　`问题追踪.md` 声明「本文件无未解决问题」，但队列实际在别的文件

`问题追踪.md:30` 这样写，而实际上：
`IMPROVEMENTS.md` 有 **6 条未勾选 `- [ ]`**、`问题清单.md:408-431` 有 **3 条「遗留待办」**、
`项目现状总览.md:410-420` 有 **9 条「工程待办」**。
→ 建议把三处待办**回填进 `问题追踪.md`**，否则「无未解决问题」永远不成立。

### 7.6　`IMPROVEMENTS.md` 自身的「现状描述」失真

`:21` 写「首页 / 错题本已是粉笔式知识树行版式」—— **错题本并没有知识树**
（`analytics:knowledgeCounts` 零调用，`KnowledgeTree` 是孤儿组件）。

### 7.7　题库数据现状（实测）

| 项 | 数值 |
|---|---|
| 行测源数据 | 7,652 个 JSON / 908,687 题 / 7,474 套（2008–2027）/ 887,538 题位 |
| 申论源数据 | 1,933 个 JSON / 7,249 题位 / 1,652 套（2008–2026） |
| 内容包 `fenbi-real-papers` | 3,491 题，答案 100% 完整，解析 100% 完整，0 占位 |
| 内容包 `fenbi-shenlun` | 5,943 题，答案 100% 完整，解析 **495 题为占位**「（粉笔源数据未提供解析）」 |
| 内容包 `fenbi-real-papers` 的 base64 图片 | 抽测 shard-0001：**1000 题里 306 题含 `data:image`**，平均 27.6 KB/题 |
| 行测空题干 | 592 道，分布在 450 套卷（5.9%） |

---

## 8. 建议修复顺序

### 第一批 —— 数据安全（改动小、收益最大）

1. **P0-3**：合并路径补 `rememberDeletedQuestions`（1 行）
2. **P0-5**：`wrong_book_overrides` 恢复走 `mappedQuestion()`（与 12 个兄弟导入器对齐）
3. **P0-4**：空题干改为「跳过该题 + 警告」，让 450 套卷可导入
4. **P0-1 + P0-2**：`source_question_index` 加 `subject` 列 + 统一命名空间 + 路径统一基准根（**一次 schema 改动解两处**）

### 第二批 —— 安全（会泄漏密钥，应与 P0 并列）

5. **S-1**：`isLocalServiceHost` 改为字面量 IP 判断，禁止主机名前缀匹配
6. **S-2**：`safeStorage` 不可用时拒绝保存并提示（对齐 `contentRepoService`）
7. **S-3**：`packId` 加正则校验 + 目标路径包含性复检
8. **S-4**：`isPrivateIpv6` 支持 `::ffff:0:0/96` 十六进制形式
9. **S-5**：CSV 导出中和 `= + - @` 前缀
10. **S-6**：恢复后进入「冲突待确认」状态，禁用自动导出
11. **S-7**：恢复用 `wal_checkpoint(TRUNCATE)` + 原子 `renameSync` + 保留安全副本

### 第三批 —— 把已完成的功能接上界面（改动小、用户立刻可感知）

12. **F-2**：挂 `BankTabs` 到 `/questions` + `/source-library`；挂 `ContentPackPanel` + `ContentRepoPanel` 到设置页；给 `/drills`、`/essay/:questionId` 加入口 → **一次接线恢复 4 个功能区**
13. **F-1**：接上 `notes:export` / `notes:exportAll`（导出按钮）、`drill:generate` 的「用 AI 优化选题」、`analytics:knowledgeCounts`（错题本知识树）、`tag:create`（新建标签）
14. **F-2 连带**：删掉或实现 `KV_KEY_AUTO_IMPORT_BUNDLED` 开关（当前界面在说谎）
15. **F-4**：`moduleGaps` / `scoreTrend` 后端加 `days`
16. **F-5**：`paperComposer` 落地 `subModuleCounts`（并与源 JSON 路径对齐）
17. **F-6**：`drillService` 传真实 subModule 弱点 + 把候选池换成「同模块全部候选」而非规则结果
18. **F-8**：`scoring.ts` 的 `percent` 分母只计已判分题
19. **F-10**：写桌面 JSON 前剥离 `data:image`
20. **F-14**：要么给专项题库补数据，要么明确下线专题练习并移除 6 个 IPC 通道

### 第四批 —— 文档与仓库卫生

21. **7.1**：确认 `题库答案及解析/` 无用后 `git rm -r --cached`（省约 2 GB pack）
22. **7.2**：`git rm --cached` 被误提交的 `.cache/` 与申论数据，修正 `.gitignore`
23. **7.4**：一次性刷新所有文档的「关键数字」表；把 **7.5** 的三处待办回填 `问题追踪.md`
24. **V-1 ~ V-6**：把 `verify:ui` / `verify:all-buttons` 改为真 Electron 测试；补备份/恢复 E2E；`verify:package` 增加真实安装+启动
25. **7.3**：渲染层分包（recharts / katex / virtuoso 动态 import）

---

## 9. 附录：审计方法与复核记录

### 9.1　使用的验证手段

| 手段 | 用途 |
|---|---|
| IPC 契约 ↔ 渲染层 `invoke()` 差集脚本 | 找出「后端实现、界面无入口」的孤岛通道 |
| 路由可达性扫描（含 `ReportTabs`、模板字面量导航） | 找出不可达路由 |
| 孤儿组件扫描（导出函数在 renderer 内 0 引用） | 找出从未挂载的组件 |
| DB 列/索引引用扫描 | 验证「0 个未引用列/索引」 |
| 全量题库扫描（7,652 文件 / 908,687 题） | 量化空题干、id 撞车、类型分布 |
| 内容包扫描（manifest + 所有 shard） | 量化答案/解析占位、base64 载荷 |
| SHA-256 逐文件比对（9,583 个文件） | 证明两目录逐字节重复 |
| 真实 SQLite 运行时探针（临时库 + 临时个人数据目录） | 复现 P0-1/2/3/5 与 F-5 |
| `typecheck` / `lint` / `test` / `build` 实跑 | 确认基线 |
| 文档断言 ↔ 代码实现逐条核对 | 找出「文档写了但代码没有」 |

### 9.2　审计过程中被**证伪并撤回**的结论（重要）

子代理初稿有 3 条结论经我独立复核后判定为误报，已从本报告剔除：

| 原结论 | 复核结果 |
|---|---|
| 「草稿纸缺擦除功能」 | ❌ **实际已实现**（`DraftPad.tsx:49/365-370/452-454`，橡皮模式完整） |
| 「编辑器缺保存前校验」 | ❌ **实际已实现**（`QuestionEditor.tsx:180-203`，题干非空 / 选项 ≥2 / 单选恰 1 全有） |
| 「`textDiff.ts` 是死代码」 | ❌ **实际被 `EssayPage.tsx:13` 使用**（版本对比功能完整） |

另有一条**我自己先前的结论被运行时证伪并撤回**：

| 原结论 | 复核结果 |
|---|---|
| 「错题混合组卷的变式题永远加不进去（`includeOriginal` 死循环）」 | ❌ **运行时证伪**：原错题 3 道、目标 8 道 → 实际得到 3 道原题 + **5 道变式题**，功能正常。静态读码误判 |

### 9.3　本报告的证据等级说明

- **【运行时已复现】**：我用真实 SQLite / 真实源数据实际跑出来的输出，均附原始日志片段。
- **【静态 + 全量语料实证】**：代码逻辑明确，且我用全量扫描量化了影响面（如 450 套卷 / 592 道空题干）。
- **【静态核实】**：代码逻辑明确且证据充分，但未在运行时构造出触发条件（如 P0-4 的运行时导入未执行）。

### 9.4　审计边界（未覆盖项）

- 未在真实 Electron 窗口中做人工交互回归（`verify:live` / `verify:recovery` 未实跑）。
- 未做性能压测（渲染层 2.83 MB bundle、9 万题导入耗时等）。
- 未审计 `tools/` 抓取脚本对粉笔接口的合规性。
- 未验证 `verify:*` 脚本在**故意破坏代码**后的失败表现（结论基于代码分析）。

### 9.5　工作区状态声明

**本次审计全程未修改项目任何代码**。曾短暂创建的临时探针与临时目录已全部删除，
最终 `git status --porcelain` 为空、`git diff` 为空。唯一被覆盖的是 `gongkao-app/out/`
（`.gitignore` 忽略的构建产物目录，被 `npm run build` 重新生成），安装包 `release/` 未动。
</pasted_content id="88bd">

## #13　2026-12-30 10:46

多开几个智能体并行查看，不要使用[Image #5] ，这种方式太慢了，除非编写代码边用，提升速度
[image]

## #14　2026-12-30 11:10

后面完善，按照要求做，你重复一下我叫你按照要求做的要求有哪些

## #15　2026-12-30 11:13

我给你定下的要求你没有完整的说明也不够全，本项目文件夹里面的要求都是，这个项目文件夹里面有多个对话，还有就是，上传到github的记忆文件也需要全部拉取下来，方便后面执行，之前的记忆文件和要求文件都很多，你现在结果全部没看了

## #16　2026-12-30 11:15　〔中途消息〕

我之前跟你说的怎么拉取的方法也忘记了吗，都说了本地有不要每次都让我用git，里面储存的有，自己读取调用

## #17　2026-12-30 11:18　〔中途消息〕

[Image #6] 这东西也不要让我来操作，都说了需要的东西你都能够打开，根本就不需要我再来手动操作了，之前的项目记忆同项目文件夹的你不会看吗

## #18　2026-12-30 11:19　〔中途消息〕

同项目文件夹的会话记忆你不会看吗，明明是一个项目的记忆文件，你就是不看

## #19　2026-12-30 11:35

不仅要拉取github上的每次的记忆文件到本地，并且还要将本项目文件夹里面有好几个会话中与项目相关的会话记忆内容以及文件，复制到文件中，并且时刻更改方便上传github下次不按照要求做，还有所有的记忆文件每次上传到github时都要写入claude code里面的本项目文件夹的记忆里面去，做好两手准备，你将所有记忆整理好后先全部放到项目文件夹里面（一样的要去重，但是为确保每次每个模型都认识知道在说什么是什么内容，所以记忆文件里面以后包括整理的都要写详细）整理记忆文件，并将上面的内容记忆文件里面没有的也添加到记忆文件中去

