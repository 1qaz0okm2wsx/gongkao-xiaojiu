/**
 * services/importer.ts — 题目导入流水线（提示词 3）。
 *
 * - 分批处理（每批 IMPORT_BATCH_SIZE=200 条），每批通过 onProgress 回调推送进度，
 *   handler 将其转发为 webContents.send('import:progress', ...) 事件。
 * - 查重以 fingerprint 为唯一键，三种策略：skip / overwrite / keep。
 * - 本模块仅通过参数获得 DbContext（type-only import），纯计算部分可单测。
 */
import { createHash, randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { IMPORT_BATCH_SIZE } from '@shared/constants';
import type {
  ImportProgress,
  ImportRowError,
  ImportStrategy,
  ImportSummary,
  QuestionImportDto
} from '@shared/types';
import type { DbContext } from '@main/db/client';
import { importBatches, questions, questionTags, tags } from '@main/db/schema';
import { queryAll } from '@main/db/sql';
import { computeDtoFingerprint } from './fingerprint';
import { normalizeStem } from '@shared/text';
import { normalizeChoiceAnswer } from './grade';
import { countQuestionImages } from './imageStats';
import { isDeletedQuestion, readDeletedQuestionKeys } from './deletedQuestionsService';

/** 单条待入库数据（含指纹） */
interface PreparedRow {
  dto: QuestionImportDto;
  fingerprint: string;
}

export function prepareRows(dtos: readonly QuestionImportDto[]): PreparedRow[] {
  return dtos.map((dto) => ({ dto, fingerprint: computeDtoFingerprint(dto) }));
}

/** 将 DTO 转为 questions 行数据（不含 id / 时间戳） */
function toRowValues(prepared: PreparedRow): {
  type: QuestionImportDto['type'];
  stem: string;
  options: QuestionImportDto['options'];
  correctAnswer: string | string[];
  explanation: string;
  module: QuestionImportDto['module'];
  subModule: string;
  difficulty: number;
  source: string;
  year: number | null;
  externalId: string | null;
  region: string;
  hasImages: boolean;
  imageCount: number;
  cognitiveLevel: QuestionImportDto['cognitiveLevel'];
  material: string | null;
  groupId: string | null;
  fingerprint: string;
} {
  const { dto } = prepared;
  const imageCount = countQuestionImages({
    stem: dto.stem,
    options: dto.options ?? null,
    material: dto.material ?? null,
    explanation: dto.explanation ?? ''
  });
  return {
    type: dto.type,
    stem: dto.stem,
    options: dto.options,
    correctAnswer:
      dto.type === 'multiple_choice' && Array.isArray(dto.correctAnswer)
        ? normalizeChoiceAnswer(dto.correctAnswer)
        : dto.correctAnswer,
    explanation: dto.explanation ?? '',
    module: dto.module,
    subModule: dto.subModule ?? '',
    difficulty: dto.difficulty ?? 3,
    source: dto.source ?? '',
    year: dto.year ?? null,
    externalId:
      typeof dto.externalId === 'string' && dto.externalId.trim() !== ''
        ? dto.externalId.trim()
        : null,
    region: dto.region ?? '',
    hasImages: imageCount > 0,
    imageCount,
    cognitiveLevel: dto.cognitiveLevel,
    material: dto.material ?? null,
    groupId: dto.groupId ?? null,
    fingerprint: prepared.fingerprint
  };
}

/** 查找或创建标签，返回标签 id 列表 */
function ensureTags(
  ctx: DbContext,
  names: readonly string[],
  cache?: Map<string, string>
): string[] {
  const ids: string[] = [];
  for (const name of names) {
    const trimmed = name.trim();
    if (trimmed.length === 0) continue;
    const cached = cache?.get(trimmed);
    if (cached !== undefined) {
      ids.push(cached);
      continue;
    }
    const existing = ctx.orm.select().from(tags).where(eq(tags.name, trimmed)).all();
    const found = existing[0];
    if (found !== undefined) {
      cache?.set(trimmed, found.id);
      ids.push(found.id);
      continue;
    }
    const inserted = ctx.orm
      .insert(tags)
      .values({ id: randomUUID(), name: trimmed, category: 'import' })
      .returning()
      .all();
    const created = inserted[0];
    if (created !== undefined) {
      cache?.set(trimmed, created.id);
      ids.push(created.id);
    }
  }
  return ids;
}

function linkTags(ctx: DbContext, questionId: string, tagIds: readonly string[]): void {
  for (const tagId of tagIds) {
    ctx.orm.insert(questionTags).values({ questionId, tagId }).onConflictDoNothing().run();
  }
}

/** 清空题目的全部标签关联（overwrite 且 preserveUserTags=false 时调用，与编辑器 replaceTags 语义一致） */
function clearTags(ctx: DbContext, questionId: string): void {
  ctx.orm.delete(questionTags).where(eq(questionTags.questionId, questionId)).run();
}

/**
 * 生成不与现有指纹冲突的变体指纹（策略 keep：作为新题保留）。
 * P2-44：同一 base 的已有 #keepN 一次范围查询缓存起来（走 fingerprint 唯一索引），
 * 不再每次尝试都做一次全表 SELECT；新生成的候选也记入缓存供同批后续行使用。
 */
function makeKeepVariantFingerprint(
  ctx: DbContext,
  baseFingerprint: string,
  cache: Map<string, Set<string>>
): string {
  let existing = cache.get(baseFingerprint);
  if (existing === undefined) {
    const prefix = `${baseFingerprint}#keep`;
    const rows = queryAll<{ fingerprint: string }>(
      ctx.raw,
      'SELECT fingerprint FROM questions WHERE fingerprint >= ? AND fingerprint < ?',
      [prefix, `${prefix}\uffff`]
    );
    existing = new Set(rows.map((row) => row.fingerprint));
    cache.set(baseFingerprint, existing);
  }
  for (let n = 1; n < 1000; n += 1) {
    const candidate = `${baseFingerprint}#keep${n}`;
    if (!existing.has(candidate)) {
      existing.add(candidate);
      return candidate;
    }
  }
  // 极端兜底：时间戳后缀
  const fallback = `${baseFingerprint}#keep${Date.now()}`;
  existing.add(fallback);
  return fallback;
}

export type ProgressCallback = (progress: ImportProgress) => void;

/** 批次元信息（由 handler 传入：来源文件名与格式） */
export interface ImportBatchMeta {
  sourceFile?: string | undefined;
  format?: 'json' | 'csv' | undefined;
}

interface ImportRun {
  prepared: PreparedRow[];
  summary: ImportSummary;
  batchId: string;
  totalBatches: number;
  totalRows: number;
  /** 进入 DTO 之前就失败的行（JSON/CSV 解析错误）：进度与批次审计必须计入 */
  preFailedCount: number;
  /** P2-42：墓碑集合整次导入只解析一次（旧实现每个 200 行批次重新 JSON.parse 整份） */
  deletedKeys: Set<string>;
  /** P2-44：每个 base 指纹的 #keepN 占用集合缓存 */
  keepVariantCache: Map<string, Set<string>>;
}

function createImportRun(
  ctx: DbContext,
  dtos: readonly QuestionImportDto[],
  strategy: ImportStrategy,
  onProgress: ProgressCallback | null,
  batchMeta: ImportBatchMeta | undefined,
  preFailed: readonly ImportRowError[]
): ImportRun {
  const prepared = prepareRows(dtos);
  const summary: ImportSummary = {
    imported: 0,
    skipped: 0,
    overwritten: 0,
    kept: 0,
    failed: [...preFailed]
  };
  const totalRows = prepared.length + preFailed.length;
  const totalBatches = Math.max(1, Math.ceil(prepared.length / IMPORT_BATCH_SIZE));

  // 创建批次记录（finishedAt 留空，导入完成后回填统计）
  const batchId = randomUUID();
  const startedAt = Date.now();
  ctx.orm
    .insert(importBatches)
    .values({
      id: batchId,
      sourceFile: batchMeta?.sourceFile ?? '',
      strategy,
      format: batchMeta?.format ?? 'json',
      totalRows,
      startedAt
    })
    .run();

  onProgress?.({
    phase: 'deduping',
    processed: preFailed.length,
    total: totalRows,
    batch: 0,
    totalBatches
  });

  return {
    prepared,
    summary,
    batchId,
    totalBatches,
    totalRows,
    preFailedCount: preFailed.length,
    deletedKeys: readDeletedQuestionKeys(ctx),
    keepVariantCache: new Map()
  };
}

/** 处理一批：查重 + 写库 + 打标签（每批一个事务，逐行 savepoint）。 */
function processImportBatch(
  ctx: DbContext,
  run: ImportRun,
  batchIndex: number,
  strategy: ImportStrategy,
  preserveUserTags: boolean,
  onProgress: ProgressCallback | null
): void {
  const { prepared, summary, batchId } = run;
  const start = batchIndex * IMPORT_BATCH_SIZE;
  const batch = prepared.slice(start, start + IMPORT_BATCH_SIZE);
  if (batch.length === 0) return;

  const fingerprints = [...new Set(batch.map((p) => p.fingerprint))];
  const existingMap = new Map<string, string>(); // fingerprint -> id
  const existingRows = ctx.orm
    .select({ id: questions.id, fingerprint: questions.fingerprint })
    .from(questions)
    .where(inArray(questions.fingerprint, fingerprints))
    .all();
  for (const row of existingRows) {
    existingMap.set(row.fingerprint, row.id);
  }
  // externalId 兜底匹配（题干被编辑/指纹带 key）：整批一次查询，避免逐行 N+1。
  const externalIds = [
    ...new Set(
      batch
        .map((p) => p.dto.externalId?.trim() ?? '')
        .filter((id) => id !== '')
    )
  ];
  const externalMap = new Map<string, string>();
  if (externalIds.length > 0) {
    const externalRows = ctx.orm
      .select({ id: questions.id, externalId: questions.externalId })
      .from(questions)
      .where(inArray(questions.externalId, externalIds))
      .all();
    for (const row of externalRows) {
      if (row.externalId !== null) externalMap.set(row.externalId, row.id);
    }
  }

  const deletedKeys = run.deletedKeys;

  // P2-41：本批所有标签名一次预取（旧实现每个标签名一次 SELECT，每行 N+1）
  const tagCache = new Map<string, string>();
  const tagNames = [
    ...new Set(
      batch
        .flatMap((row) => row.dto.tags ?? [])
        .map((name) => name.trim())
        .filter((name) => name !== '')
    )
  ];
  for (let offset = 0; offset < tagNames.length; offset += 500) {
    const chunk = tagNames.slice(offset, offset + 500);
    for (const row of ctx.orm.select().from(tags).where(inArray(tags.name, chunk)).all()) {
      tagCache.set(row.name, row.id);
    }
  }

  ctx.orm.transaction(() => {
    for (let i = 0; i < batch.length; i += 1) {
      const preparedRow = batch[i];
      if (preparedRow === undefined) continue;
      const index = start + i;
      // 用户明确删除过的题：即使内容包/源题库重新导入，也不能静默复活。
      if (
        isDeletedQuestion(
          deletedKeys,
          preparedRow.dto.externalId,
          preparedRow.fingerprint
        )
      ) {
        summary.skipped += 1;
        continue;
      }
      // 逐行 savepoint：某行写题库/标签失败时只回滚这一行，不能留下半条题或
      // 把整个批次静默标成成功（此前 catch 只记录失败，但已写入的部分会提交）。
      const savepoint = `import_row_${batchIndex}_${i}`;
      ctx.raw.exec(`SAVEPOINT ${savepoint}`);
      try {
        let existingId = existingMap.get(preparedRow.fingerprint);
        // 题干被编辑过 / 内容包指纹带 key 时，fingerprint 可能对不上；
        // externalId 唯一且稳定，作为兜底匹配，避免重导入时撞唯一约束整行失败。
        if (existingId === undefined) {
          const externalId = preparedRow.dto.externalId?.trim() ?? '';
          if (externalId !== '') existingId = externalMap.get(externalId);
        }
        const rowValues = toRowValues(preparedRow);
        const tagIds = ensureTags(ctx, preparedRow.dto.tags ?? [], tagCache);

        if (existingId !== undefined) {
          if (strategy === 'skip') {
            // 已存在的题（例如先由内容包导入）可能缺少来源 id / 地区：
            // 这里只补空值，不覆盖已有内容，保证后续回源修复能找到唯一题目 id。
            if (rowValues.externalId !== null || rowValues.region !== '') {
              ctx.raw
                .prepare(
                  `UPDATE questions
                   SET external_id = COALESCE(external_id, ?),
                       region = CASE WHEN region = '' OR region IS NULL THEN ? ELSE region END
                   WHERE id = ?`
                )
                .run(rowValues.externalId, rowValues.region, existingId);
            }
            summary.skipped += 1;
          } else if (strategy === 'overwrite') {
            ctx.orm
              .update(questions)
              .set({ ...rowValues, updatedAt: Date.now() })
              .where(eq(questions.id, existingId))
              .run();
            if (!preserveUserTags) clearTags(ctx, existingId);
            linkTags(ctx, existingId, tagIds);
            summary.overwritten += 1;
          } else {
            // keep：作为新题保留（使用变体指纹绕过唯一约束）
            const variant = makeKeepVariantFingerprint(
              ctx,
              preparedRow.fingerprint,
              run.keepVariantCache
            );
            const newId = randomUUID();
            ctx.orm
              .insert(questions)
              .values({
                id: newId,
                ...rowValues,
                fingerprint: variant,
                // keep 是新题副本，不能复用同一粉笔题目 id（唯一索引会冲突）；
                // 稳定去重身份改由 dedupeKey（导出时写入 fingerprint）保留。
                externalId: null,
                importBatchId: batchId,
                createdAt: Date.now(),
                updatedAt: Date.now()
              })
              .run();
            linkTags(ctx, newId, tagIds);
            summary.kept += 1;
          }
        } else {
          const newId = randomUUID();
          ctx.orm
            .insert(questions)
            .values({
              id: newId,
              ...rowValues,
              importBatchId: batchId,
              createdAt: Date.now(),
              updatedAt: Date.now()
            })
            .run();
          linkTags(ctx, newId, tagIds);
          // 同一批次内的后续重复行也要命中策略（skip/overwrite），
          // 不能等到撞 SQLite 唯一索引才报一条难懂的 UNIQUE 错误。
          existingMap.set(preparedRow.fingerprint, newId);
          const insertedExternalId = preparedRow.dto.externalId?.trim() ?? '';
          if (insertedExternalId !== '') externalMap.set(insertedExternalId, newId);
          summary.imported += 1;
        }
        ctx.raw.exec(`RELEASE ${savepoint}`);
      } catch (error) {
        try {
          ctx.raw.exec(`ROLLBACK TO ${savepoint}`);
          ctx.raw.exec(`RELEASE ${savepoint}`);
        } catch (rollbackError) {
          console.warn('[import] savepoint rollback failed:', rollbackError);
        }
        summary.failed.push({
          index,
          reason: error instanceof Error ? error.message : String(error)
        });
      }
    }
  });

  onProgress?.({
    phase: 'writing',
    processed: run.preFailedCount + Math.min(start + batch.length, prepared.length),
    total: run.totalRows,
    batch: batchIndex + 1,
    totalBatches: run.totalBatches
  });
}

function finalizeImportRun(
  ctx: DbContext,
  run: ImportRun,
  onProgress: ProgressCallback | null
): ImportSummary {
  const { summary, batchId } = run;
  // 回填批次统计（finishedAt + 各项计数）
  ctx.orm
    .update(importBatches)
    .set({
      imported: summary.imported,
      skipped: summary.skipped,
      overwritten: summary.overwritten,
      kept: summary.kept,
      failedCount: summary.failed.length,
      finishedAt: Date.now()
    })
    .where(eq(importBatches.id, batchId))
    .run();

  onProgress?.({
    phase: 'done',
    processed: run.totalRows,
    total: run.totalRows,
    batch: run.totalBatches,
    totalBatches: run.totalBatches
  });
  return summary;
}

/** 让出事件循环：大文件手动导入期间主进程仍要响应其它 IPC（切页/取消/进度渲染）。 */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * 执行导入（同步版本，供内容包/源卷导入在分片之间自行让出事件循环时使用）。
 *
 * @param preFailed 进入 DTO 前就失败的行（CSV 映射/JSON 解析错误）；
 *   必须计入 import_batches.total_rows / failed_count，否则审计记录与实际源行数对不上。
 */
/** P2-18：导入中途抛错也要收尾批次行（写 finished_at），不能留下永远 finished_at=NULL 的幽灵批次 */
function failImportRun(ctx: DbContext, run: ImportRun): void {
  try {
    const { summary, batchId } = run;
    ctx.orm
      .update(importBatches)
      .set({
        imported: summary.imported,
        skipped: summary.skipped,
        overwritten: summary.overwritten,
        kept: summary.kept,
        failedCount: summary.failed.length,
        finishedAt: Date.now()
      })
      .where(eq(importBatches.id, batchId))
      .run();
  } catch (error) {
    console.warn('[import] 导入异常后收尾批次行失败：', error);
  }
}

export function executeImport(
  ctx: DbContext,
  dtos: readonly QuestionImportDto[],
  strategy: ImportStrategy,
  onProgress: ProgressCallback | null,
  preserveUserTags = true,
  batchMeta?: ImportBatchMeta,
  preFailed: readonly ImportRowError[] = []
): ImportSummary {
  const run = createImportRun(ctx, dtos, strategy, onProgress, batchMeta, preFailed);
  try {
    for (let batchIndex = 0; batchIndex < run.totalBatches; batchIndex += 1) {
      processImportBatch(ctx, run, batchIndex, strategy, preserveUserTags, onProgress);
    }
  } catch (error) {
    failImportRun(ctx, run);
    throw error;
  }
  return finalizeImportRun(ctx, run, onProgress);
}

/** 执行导入（异步版本）：每批之间让出事件循环，手动大文件导入不阻塞界面。 */
export async function executeImportAsync(
  ctx: DbContext,
  dtos: readonly QuestionImportDto[],
  strategy: ImportStrategy,
  onProgress: ProgressCallback | null,
  preserveUserTags = true,
  batchMeta?: ImportBatchMeta,
  preFailed: readonly ImportRowError[] = []
): Promise<ImportSummary> {
  const run = createImportRun(ctx, dtos, strategy, onProgress, batchMeta, preFailed);
  try {
    for (let batchIndex = 0; batchIndex < run.totalBatches; batchIndex += 1) {
      await yieldToEventLoop();
      processImportBatch(ctx, run, batchIndex, strategy, preserveUserTags, onProgress);
    }
  } catch (error) {
    failImportRun(ctx, run);
    throw error;
  }
  return finalizeImportRun(ctx, run, onProgress);
}

/** 批次列表（导入历史；新在前） */
export function listImportBatches(ctx: DbContext, limit = 50): Array<{
  id: string;
  sourceFile: string;
  strategy: string;
  format: string;
  totalRows: number;
  imported: number;
  skipped: number;
  overwritten: number;
  kept: number;
  failedCount: number;
  startedAt: number;
  finishedAt: number | null;
  questionCount: number;
}> {
  const rows = ctx.orm.select().from(importBatches).all();
  const sorted = rows.sort((a, b) => b.startedAt - a.startedAt).slice(0, Math.max(1, Math.min(500, limit)));
  const ids = sorted.map((r) => r.id);
  const countRows = ids.length > 0
    ? queryAll<{ batch_id: string; c: number }>(
        ctx.raw,
        `SELECT import_batch_id AS batch_id, COUNT(*) AS c FROM questions
         WHERE import_batch_id IN (${ids.map(() => '?').join(',')}) GROUP BY import_batch_id`,
        ids
      )
    : [];
  const counts = new Map(countRows.map((r) => [r.batch_id, r.c]));
  return sorted.map((r) => {
    const cnt = counts.get(r.id) ?? 0;
    return {
      id: r.id,
      sourceFile: r.sourceFile,
      strategy: r.strategy,
      format: r.format,
      totalRows: r.totalRows,
      imported: r.imported,
      skipped: r.skipped,
      overwritten: r.overwritten,
      kept: r.kept,
      failedCount: r.failedCount,
      startedAt: r.startedAt,
      finishedAt: r.finishedAt ?? null,
      questionCount: cnt
    };
  });
}

/** 按批次删除题目（撤销一批错误导入；走 deleteQuestions 级联清洗） */
export function deleteImportBatch(ctx: DbContext, batchId: string, deleteQuestionsFn: (ctx: DbContext, ids: string[]) => number): number {
  const rows = ctx.orm
    .select({ id: questions.id })
    .from(questions)
    .where(eq(questions.importBatchId, batchId))
    .all();
  const ids = rows.map((r) => r.id);
  const deleted = ids.length > 0 ? deleteQuestionsFn(ctx, ids) : 0;
  // 批次记录本身保留作为审计痕迹，但标记题目已清空（questionCount 查询时自然为 0）
  return deleted;
}

/** 全库查重扫描：返回指纹重复的分组 */
export function scanDuplicates(ctx: DbContext): Array<{ fingerprint: string; questionIds: string[]; preview: string }> {
  // P2-43：不再把整张 questions 表（id + 完整 stem）一次性 select().all() 进数组；
  // 用 SQLite 游标逐行迭代，分组键用归一化题干的 sha256（64 字节 key）而不是整段题干，
  // 50 万题时峰值内存大幅下降。fingerprint 字段返回归一化题干的 sha256 作为分组键。
  const stmt = ctx.raw.prepare<[], { id: string; stem: string }>('SELECT id, stem FROM questions');
  const groups = new Map<string, { ids: string[]; preview: string }>();
  for (const row of stmt.iterate()) {
    const key = createHash('sha256')
      .update(normalizeStem(row.stem), 'utf8')
      .digest('hex');
    const list = groups.get(key);
    if (list !== undefined) {
      list.ids.push(row.id);
    } else {
      groups.set(key, { ids: [row.id], preview: row.stem.slice(0, 80) });
    }
  }
  const out: Array<{ fingerprint: string; questionIds: string[]; preview: string }> = [];
  for (const [fingerprint, value] of groups) {
    if (value.ids.length > 1) {
      out.push({ fingerprint, questionIds: value.ids, preview: value.preview });
    }
  }
  return out;
}
