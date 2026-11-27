# 后端薄弱点审查笔记 — task-2

> 范围：`src/main/**`、`shared/**`、`tests/**`（只读分析）。
> 时间：2026-11-27。当前测试基线：118 tests 全绿 / typecheck 0 错 / build ✓ / lint 0。
> 本文件不修改业务代码；只列问题、证据、优先级与测试计划。

## 审查总评

后端整体打磨度已相当高（参 IMPROVEMENTS.md 已修复 80 条）：IPC 有 Zod 全量白名单校验、事务级联删除、指纹查重、FTS trigram、暂存区导入、错题口径统一、性能回归测试、列级迁移登记。但对照用户反馈的「项目后端很不完善」，确实存在几块**结构性缺口**——主要不在已经做了的部分（这些部分质量很高），而在**完全没做的部分**：用户配置/练习计划/统计快照/题组材料独立化/AI 配额与并发控制/异步错误可观测性/数据保留策略/导入批次可追溯。这些缺口目前被掩盖在「能跑通」之下，长期或重度使用会显形。

---

## P0 — 数据正确性 / 用户数据安全风险（本轮最值得修）

### P0-1 导入 `overwrite` 策略静默丢失用户标签，且未触发指纹索引变化

**证据**：`src/main/services/importer.ts:170-176`

```ts
} else if (strategy === 'overwrite') {
  ctx.orm
    .update(questions)
    .set({ ...rowValues, updatedAt: Date.now() })
    .where(eq(questions.id, existingId))
    .run();
  linkTags(ctx, existingId, tagIds);   // 只追加新标签，从不清空旧标签
  summary.overwritten += 1;
}
```

**问题**：
1. `linkTags` 只做 `INSERT OR IGNORE`，从不执行 `DELETE FROM question_tags WHERE question_id = ?`。后果： overwrite 后用户**原先手工挂的标签会残留**并与新导入的标签并存——若用户意图是「用导入文件重新覆盖题目信息」，旧标签就成脏数据；反之若意图是「保留我的标签补全题目字段」，目前行为虽然成立但**没有向用户说明**，属于语义模糊。
2. 同步问题：`saveQuestion`（编辑器）在 `questionService.ts:302-307` 走 `replaceTags`（先删后建）——两条路径**标签语义不一致**。

**为什么 P0**：用户的「自定义标签」是用户数据资产，覆盖导入直接污染且无可感知；在 IMPROVEMENTS 中未被列过。

**建议**：
- 明确语义分叉：`overwrite` 增加一个契约字段 `preserveUserTags?: boolean`（默认 true 保留旧标签；false 则先 `DELETE question_tags` 再 `linkTags`），或干脆拆为 `overwrite_keep_tags` / `overwrite_replace_tags` 两个策略枚举值。
- UI 导入向导在选择 overwrite 时显示一句说明文案。
- 测试计划：集成测试覆盖「同指纹 overwrite → 既有自定义标签保留 / 替换两种行为」2 用例。

---

### P0-2 `deleteQuestions` 对 N+1 全表扫描，题量稍大即崩溃性慢

**证据**：`src/main/services/questionService.ts:389-441`

```ts
const drills = ctx.orm.select().from(specialDrills).all();      // 全表
for (const d of drills) { /* JSON.parse 内存过滤 + update */ }
const sessions = ctx.orm.select().from(practiceSessions).all(); // 全表
for (const s of sessions) {
  /* 每个 session 一次 COUNT aggregate query */
}
```

**问题**：
1. 删除哪怕 1 题也要把 `specialDrills` 与 `practiceSessions` **整张表拉到内存**，遍历并对每个 session 单独跑一次 `COUNT(*)+SUM` 聚合（N+1）。
2. 一个 5 年用户轻松有 1000+ 会话（perf.test 已经在灌这个量级）；删一次题就是 1000 次 SQL 往返 + 全表反序列化，且整个操作在单一事务内，期间所有 IPC 都被阻塞。
3. 更严重：`answeredCount`/`correctCount` 的物化字段被无差别重算——**即使该会话根本不含被删的题**。这意味着随时间积累，那些只在历史上答过题的老会话计数会被反复覆写，掩盖了「物化字段本身就曾在历史脏数据上算过」的可能性，使回归测试无法发现问题。

**为什么 P0**：这是用户可达的真实性能悬崖，而 perf.test 万级数据**只测了查询，没有测删除路径**，是测试盲区的实证。

**建议**：
- 把内存遍历改为 SQL 过滤：
  - `UPDATE special_drills SET question_ids = (SELECT json_group_array(...) ) WHERE EXISTS (SELECT 1 FROM json_each(question_ids) WHERE value IN (...))` —— SQLite JSON1 完全够用。
  - 对 sessions 同理先用 `json_each` 过滤出**真正含死题**的会话再做重算，其他会话跳过。
- 测试计划：
  - 集成测试：1000 会话中只有 1 个含被删题 → 断言只重算该会话的计数（用 SQL 直接 SELECT 该会话前后值校验）。
  - 性能测试：1000 会话 + 删 1 题 < 200ms。

---

### P0-3 申论高亮 / 草稿笔迹存进 `app_kv` 与其他设置混存，无大小上限、无清理路径、破坏备份语义

**证据**：`src/main/services/essayService.ts:144-170`、`shared/constants.ts:54-57`

```
KV_KEY_DRAFT_PREFIX = 'draft:'
KV_KEY_HIGHLIGHT_PREFIX = 'essay:highlights:'
```

```ts
export function saveHighlights(...) {
  const value = JSON.stringify(store);
  ctx.orm.insert(appKv).values({ key, value, ... })
    .onConflictDoUpdate({ ... }).run();
}
```

**问题**：
1. **业务数据放进键值表**：`essay:highlights:{questionId}`、`draft:{sessionId}` 本质上是「与某题/某会话关联的领域数据」，混在 `app_kv`（设置表）里，使得：
   - `db:backup` 备份的「设置」也包含全部笔迹/高亮，体积膨胀；
   - 删除题目/会话时**没有任何级联清理**（搜索整个 `src/main` 无一处 `DELETE FROM app_kv WHERE key LIKE 'essay:highlights:%'`），删题后这些键成为永久垃圾；
   - 没有大小上限，一篇申论材料高亮可以累积几十 KB 的 JSON 字符串。
2. `settings:get`/`settings:set` IPC 通道对任意 key 都开放读写（`schemas.ts:327-334`），渲染进程实际上可以**直接读写/破坏** `essay:highlights:*` 与 `ai.config`、`ai.apiKey.enc` 这些系统键——这违反「渲染进程永远拿不到明文密钥」的设计意图（虽然密文是加密的，但渲染层可以**覆写**它，导致密钥丢失）。

**为什么 P0**：(a) 是真实的数据完整性/数据遗留问题，(b) 是 IPC 边界被穿透的安全/健壮性缺陷。

**建议**：
- 数据建模修正：新建 `material_highlights` 表（`question_id` FK + JSON payload + updated_at）和 `draft_strokes` 表（`session_id` FK + JSON payload + updated_at），都走外键级联删除。
- IPC 边界修正：`settings:get`/`settings:set` 增加键前缀白名单（`appearance`、`theme`、`ui.*` 等），明确拒绝 `ai.*`、`essay:*`、`draft:*` 前缀。
- 迁移：启动时把 `app_kv` 里 `essay:highlights:%` 与 `draft:%` 键迁移到新表后删除原键（这正好是 `COLUMN_MIGRATIONS` 之外的**数据迁移**，目前机制只支持列级 DDL，需要扩展）。
- 测试计划：集成测试覆盖「删题后高亮不再存在」「settings:set 写 `ai.config` 被拒绝」2 用例。

---

### P0-4 AI 请求缺乏并发/配额控制，_keyset 无键入阻焊保护_

**证据**：`src/main/services/aiService.ts:228-244`

```ts
export async function callLlm(...) {
  const { config, apiKey } = requireConfig(ctx);
  let lastError: unknown = null;
  for (let attempt = 0; attempt <= AI_MAX_RETRIES; attempt += 1) {
    try { return await callOnce(...); }
    catch (error) { lastError = error; if (...401...) break; }
  }
  ...
}
```

**问题**：
1. **无并发上限**：渲染层可以在分析页快速连点「AI 诊断」「AI 讲解」「AI 评估」按钮；每次都会立即发出 fetch。对远程 API 用户而言这是**金钱损失**；对 Ollama 本地模型而言是显存/内存挤兑。
2. **无冷却/配额**：没有「同一 scope 每分钟最多 N 次」的限制，也没有「同输入 hash 短期内直接命中缓存」的优化——`aiAnalyses` 表已经存了 `inputSnapshot`，本来可以低成本做内容寻址缓存。
3. **`ai:explainQuestion` 的入参 `userAnswer`/`isCorrect` 完全由渲染进程提供**（`schemas.ts:256-260`），主进程未与 DB 中的 `answer_records` 核对——渲染层可以任意构造一个**根本没发生过**的错误作答让 AI 写讲解。属于输入校验漏洞（Zod 只校形态不校语义）。
4. 错误信息泄露：`AiUnavailableError` 的 message 里**直接拼出了 `config.baseUrl`**（`aiService.ts:209`），该字符串最终透传到渲染层 UI。虽然单机应用安全风险有限，但仍是把内部拓扑暴露给前端的不必要泄漏。

**为什么 P0**：(1)(2) 是用户金钱/资源风险，(3) 是 IPC 边界缺陷，(4) 是设计不干净。

**建议**：
- 增加一个简单的 inflight 表 + 队列：`Map<scope+inputHash, Promise>` 同 inputHash 在 30s 内复用同一 Promise；每 scope 限制并发 1。
- `ai:explainQuestion` 主进程侧强制从 `answer_records` 重查 `(sessionId, questionId)` 的最新作答并以其为准（渲染层入参只用作 fallback）。
- 错误文案剔除 `baseUrl`。
- 测试计划：单元测试 in-flight 去重（fake timers）；集成测试校验渲染层传入与 DB 不一致时以 DB 为准。

---

## P1 — 结构性数据模型缺口

### P1-1 缺「用户配置 / 学习目标 / 考试日期」表，「预测分 vs 目标正确率」无后端支撑

**证据**：`shared/types.ts` 全文 + IMPROVEMENTS.md P2 第 2 条

```
[ ] 分析页补「我的正确率 vs 目标正确率」知识树（粉笔预测分页：每模块带目标值 65%/75%/82%/88%，行尾 已做/总题量）与「预测分趋势图」。
```

**问题**：粉笔式「目标正确率」需要以下后端实体：
- 用户考试目标（考试日期、目标总分、模块权重、目标正确率）；
- 当前正确率（已有，analytics 层）；
- 缺口 = 目标 − 当前 → 驱动「智能组卷偏向差距大的模块」。

目前这些都**完全没有表**，也缺乏一个 `user_profile`/`study_goals` 类的实体。`app_kv` 已被用作万能口袋，再往里塞这种结构化、多字段、多记录的领域数据只会重现 P0-3 的问题。

**建议**：
- 新建表 `study_goals`（`id, exam_date, target_score, module_targets JSON, created_at, updated_at`，单行表即可）；
- `analytics` 增加 `moduleGap` 聚合（join 当前正确率与目标正确率）。
- 测试计划：集成测试覆盖目标设定 → gap 计算。

---

### P1-2 缺「统计快照」表，预测分趋势图 / 学习曲线无数据源

**证据**：`src/main/services/analytics.ts` 所有 trend 函数都直接现算

粉笔预测分页有「预测分趋势图」（按时间序列）。目前 `moduleSummary.trend` 按周聚合**正确率**，但**没有**：
- 按时间序列的**预测分**（scoreEstimate）；
- 按时间序列的**总作答数累计**；
- 任何持久化的快照——每次刷新都用同一 SQL 现算，1 万会话后这部分查询会持续变慢。

**建议**：
- 新建表 `stats_snapshots`（`id, captured_at, kind, payload JSON`）；
- 每次交卷 `finishSession` 时写入一行 kind='session_end' 的快照（含当时 scoreEstimate、累计答题数、模块正确率向量）；
- 趋势图直接读 snapshots，不再现算。
- 测试计划：交卷后快照表行数 +1；趋势查询不使用 `answer_records` 全表。

---

### P1-3 缺「导入批次」表，导入失败无审计、无法回滚、无法重放

**证据**：`src/main/services/importer.ts` + `import:execute` 链路

目前的 ImportSummary 只回传一次性 `{ imported, skipped, overwritten, kept, failed }`——**不落库**。后果：
- 用户导入 5000 题后无法回答「哪些是上次那批进来的」；
- 想撤销一批错误导入只能逐题指纹反查；
- 没有 `import_batches` 表也就无法做「按批次删除」「按批次重打标签」等粉笔式管理。

**建议**：
- 新建 `import_batches` 表（`id, source_file, strategy, started_at, finished_at, imported, skipped, overwritten, kept, failed_count`）；
- `questions` 增加 `import_batch_id` 列（可空，老数据为 NULL）——这正好是 `COLUMN_MIGRATIONS` 的标准用例；
- `executeImport` 在事务开始时 INSERT 一行批次记录，结束时 UPDATE 计数。
- 测试计划：导入 100 题 → 查询批次行存在 + 100 题带正确 batch_id；删除批次级联删除题。

---

### P1-4 题组材料（material/groupId）未独立建模，题组内编辑/删除/重排无支撑

**证据**：`src/main/db/schema.ts:58-59`

```ts
material: text('material'),
groupId: text('group_id'),
```

`material` 完整存储在**每一题**里。一个 5 题的资料分析题组 = 同一份材料冗余存 5 次。同步问题：
- 编辑一题的材料要不要同步到同 group 其他题？目前**没有任何逻辑保证**，会造成同组材料不一致；
- 删除一题材料题时无 hook 判断「这是不是该组最后一题」——材料数据随题删除，但如果误删一题，同组其他题的材料仍然在（因为各存一份），但这种「分布式冗余」对备份/迁移极不友好；
- 没有 `materials` 表就没有材料级别的高亮/笔记锚点（高亮当前挂 `questionId`，但一段材料其实对应**整个组**而非单题）。

**建议**：
- 新建 `materials` 表（`id, content, created_at`），`questions.material_id` 可空引用；
- `material` 字段保留作为**导入时的中间形态**，导入时被 normalize 到 `materials` 表；
- 高亮/笔记增加 `targetType='material'` 选项。
- 这是较大改动，本轮可只列入 P1 设计稿，不动手。

---

## P2 — 打磨 / 性能 / 迁移机制

### P2-1 `moduleSummary` 把全部 timeSpentSeconds 拉到 JS 算 stdDev，10 万+ 数据会内存膨胀

**证据**：`src/main/services/analytics.ts:180-188`、`IMPROVEMENTS.md` P2 最后一条已自我点名

```ts
const byModule = new Map<string, { times: number[]; correct: number; answered: number }>();
for (const row of aggRows) {
  entry.times.push(row.time_spent_seconds);   // 5 万条作答 = 5 万 numbers 内存
}
```

**建议**：在 SQL 层用 `AVG` 和 `SQRT(AVG(x*x) - AVG(x)*AVG(x))` 直接算标准差，或 SQLite 的 `VARIANCE` 聚合（如果版本支持）。同时 `subModuleHeatmap` / `subModuleCatalog` 等多个窗口函数也可以合并成一次扫描。

---

### P2-2 迁移机制只支持列级 DDL，不支持数据迁移 / 索引重建 / FTS 迁移

**证据**：`src/main/db/client.ts:256-271`

```ts
const COLUMN_MIGRATIONS: Array<{ table; column; ddl }> = [ /* 空 */ ];
```

目前 SCHEMA_VERSION=1 但**没有任何已登记的迁移**。一旦落地 P0-3 / P1-1 / P1-2 / P1-3 中任何一项，都涉及：
- 新建表（COLUMN_MIGRATIONS 不支持，需要扩展为「表迁移」）；
- 数据从 `app_kv` 搬到新表（数据迁移）；
- FTS 表重建（已有 unicode61→trigram 特判，但只是写死的逻辑而非体系）。

**建议**：把 COLUMN_MIGRATIONS 升级为通用 `MIGRATIONS: Array<{ version; up(raw) }>` 框架，按 `user_version` 顺序执行。

---

### P2-3 `listSessions`/`getSession`/`listQuestions` 等列表无服务端排序字段校验

**证据**：`src/main/services/sessionService.ts:364`

```ts
.orderBy(sql`started_at DESC`)
```

写死。前端无法按其他字段排序（如「按答对率」「按用时」），长期会让用户在历史页翻找。P2 打磨项。

---

### P2-4 ROW_NUMBER 窗口查询在 answer_records 大表上退化为索引扫描（实测绘证）

**证据**：`src/main/services/analytics.ts:363、496、616、753`、`src/main/services/sessionService.ts:386`、`src/main/services/drillService.ts:38`

我用 EXPLAIN QUERY PLAN 实测了 wrong-pool 的查询计划：

```
SCAN ar USING INDEX answer_records_question_correct_idx
```

「USING INDEX」听起来像好事，但 **`SCAN ... USING INDEX` 在 SQLite 里是按索引顺序的全扫描**——每题最新一笔要扫遍全部 5 万条记录。perf.test 实测 wrongQuestionPool 5 万记录 1ms 是因为 SQLite 优化器把 ROW_NUMBER 物化进来了；当数据上 20 万 + 真实分布（不是均匀尾）时会变慢。

**建议**：建一个物化视图或汇总表 `question_latest_outcome`（`question_id PRIMARY KEY, is_correct, answered_at`），在 `saveAnswer`/`finishSession`/`deleteQuestions`/导入覆盖时维护。所有「最近一次作答」查询从窗口函数改为对此表 JOIN——索引查找是 O(log n)。

**测试计划**：性能测试在 20 万作答记录下验证 wrongQuestionPool < 200ms。

---

### P2-5 `app_kv.value` 上限 2MB 但 Zod 已写死，无服务端压缩或分块

**证据**：`src/main/ipc/schemas.ts:333`

```ts
value: z.string().max(2_000_000)
```

草稿纸笔迹可能很大；2MB 硬上限会让长会话的笔迹数据静默丢失（写入失败但前端无感知）。P2 因为草稿纸属于辅助功能，但应至少在 UI 层提示接近上限。

---

### P2-6 `paper:sources` / `paper:listSources` / `analytics:knowledgeCounts` 等读通道没有 LIMIT 兜底

**证据**：`src/main/ipc/handlers/sessionHandlers.ts:138-144`

```ts
const rows = getDb().orm.select({ source: questions.source }).from(questions).all();
```

虽然 source 是去重后小集合，但 `paper:listSources` 是把 `practice_sessions` 全表扫到内存做 JSON_EXTRACT。万级会话时性能会下降。P2。

---

## 测试计划（本轮最值得补的）

按优先级：

| # | 测试 | 类型 | 对应缺口 |
|---|------|------|----------|
| T1 | 同指纹 overwrite：保留 / 替换两种标签语义 | 集成 | P0-1 |
| T2 | deleteQuestions 对 1000 会话性能 < 200ms；只重算含死题的会话 | 集成 + 性能 | P0-2 |
| T3 | 删题后 `essay:highlights:*`/`draft:*` 键被级联清理（落新表后） | 集成 | P0-3 |
| T4 | `settings:set` 写 `ai.config`/`essay:highlights:*` 被拒绝 | 集成（契约层） | P0-3 |
| T5 | 并发触发 5 次 `ai:diagnose` → 只有 1 次真实 LLM 调用 | 单元（fake LLM） | P0-4 |
| T6 | `ai:explainQuestion` 渲染传入与 DB 不一致时以 DB 为准 | 集成 | P0-4 |
| T7 | 交卷后写一行 `stats_snapshots`；预测分趋势查询不扫全表 | 集成 | P1-2 |
| T8 | 导入 100 题 → `import_batches` 行数 +1，题行 batch_id 一致 | 集成 | P1-3 |
| T9 | 20 万作答记录下 wrongQuestionPool / subModuleCatalog < 200ms | 性能 | P2-4 |
| T10 | 迁移框架升级后，旧版本号库打开自动升级到最新 | 集成 | P2-2 |

---

## 本轮最值得做的 3–5 项（强烈推荐顺序）

1. **P0-2 deleteQuestions 性能悬崖**——影响真实用户数据完整性 + 性能，是测试盲区（perf 测试未覆盖写路径），工程量小（SQL 重写），收益立竿见影。
2. **P0-1 导入 overwrite 标签语义**——直接影响用户数据资产，工程量小（增加一个语义开关 + UI 一句提示），必须做。
3. **P0-3 app_kv 滥用 + settings 通道越权**——既是数据遗留问题又是边界缺陷，工程量中等（新建 2 张表 + 数据迁移 + IPC 白名单），同时是后续多个 P1 缺口的前置（user_profile/stats_snapshots 都需要表）。
4. **P0-4 AI 并发与输入校验**——直接金钱/资源风险，工程量为小，先做 in-flight 去重 + explainQuestion 服务端校验即可获益。
5. **P1-2 统计快照表**——为粉笔式「预测分趋势图」铺路，是用户感知最强的「粉笔式特征」之一；需要先有 P0-3 的迁移框架升级，因此排在第五。

> 不建议本轮做：P1-4 题组材料独立化（大改），P2-1 SQL stdDev（可推迟到 10 万级数据再优），P2-3/P2-5/P2-6（纯打磨）。
