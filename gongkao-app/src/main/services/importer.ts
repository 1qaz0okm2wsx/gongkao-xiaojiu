/**
 * services/importer.ts — 题目导入流水线（提示词 3）。
 *
 * - 分批处理（每批 IMPORT_BATCH_SIZE=200 条），每批通过 onProgress 回调推送进度，
 *   handler 将其转发为 webContents.send('import:progress', ...) 事件。
 * - 查重以 fingerprint 为唯一键，三种策略：skip / overwrite / keep。
 * - 本模块仅通过参数获得 DbContext（type-only import），纯计算部分可单测。
 */
import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { IMPORT_BATCH_SIZE } from '@shared/constants';
import type {
  ImportProgress,
  ImportStrategy,
  ImportSummary,
  QuestionImportDto
} from '@shared/types';
import type { DbContext } from '@main/db/client';
import { importBatches, questions, questionTags, tags } from '@main/db/schema';
import { computeDtoFingerprint } from './fingerprint';
import { normalizeChoiceAnswer } from './grade';
import { countQuestionImages } from './imageStats';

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
function ensureTags(ctx: DbContext, names: readonly string[]): string[] {
  const ids: string[] = [];
  for (const name of names) {
    const trimmed = name.trim();
    if (trimmed.length === 0) continue;
    const existing = ctx.orm.select().from(tags).where(eq(tags.name, trimmed)).all();
    const found = existing[0];
    if (found !== undefined) {
      ids.push(found.id);
      continue;
    }
    const inserted = ctx.orm
      .insert(tags)
      .values({ id: randomUUID(), name: trimmed, category: 'import' })
      .returning()
      .all();
    const created = inserted[0];
    if (created !== undefined) ids.push(created.id);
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

/** 生成不与现有指纹冲突的变体指纹（策略 keep：作为新题保留） */
function makeKeepVariantFingerprint(ctx: DbContext, baseFingerprint: string): string {
  for (let n = 1; n < 1000; n += 1) {
    const candidate = `${baseFingerprint}#keep${n}`;
    const hit = ctx.orm
      .select({ id: questions.id })
      .from(questions)
      .where(eq(questions.fingerprint, candidate))
      .all();
    if (hit.length === 0) return candidate;
  }
  // 极端兜底：时间戳后缀
  return `${baseFingerprint}#keep${Date.now()}`;
}

export type ProgressCallback = (progress: ImportProgress) => void;

/** 批次元信息（由 handler 传入：来源文件名与格式） */
export interface ImportBatchMeta {
  sourceFile?: string | undefined;
  format?: 'json' | 'csv' | undefined;
}

/**
 * 执行导入：分批查重 + 写库 + 打标签。
 * 每批在一个事务内完成，失败仅影响该批，已完成的批次保留。
 *
 * 同时在 import_batches 落一行批次记录（可追溯/审计），导入的题目通过
 * questions.import_batch_id 关联——用户可回答「哪些是上次那批进来的」。
 *
 * overwrite 策略的标签语义由 `preserveUserTags` 控制（默认 true 保留用户手工标签）：
 * - true：合并——用户旧标签保留，叠加导入文件中的标签（向后兼容的历史行为）
 * - false：替换——先清空旧标签再以导入文件为准（与编辑器 saveQuestion 的 replaceTags 语义一致）
 */
export function executeImport(
  ctx: DbContext,
  dtos: readonly QuestionImportDto[],
  strategy: ImportStrategy,
  onProgress: ProgressCallback | null,
  preserveUserTags = true,
  batchMeta?: ImportBatchMeta
): ImportSummary {
  const prepared = prepareRows(dtos);
  const summary: ImportSummary = { imported: 0, skipped: 0, overwritten: 0, kept: 0, failed: [] };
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
      totalRows: prepared.length,
      startedAt
    })
    .run();

  onProgress?.({
    phase: 'deduping',
    processed: 0,
    total: prepared.length,
    batch: 0,
    totalBatches
  });

  for (let batchIndex = 0; batchIndex < totalBatches; batchIndex += 1) {
    const start = batchIndex * IMPORT_BATCH_SIZE;
    const batch = prepared.slice(start, start + IMPORT_BATCH_SIZE);
    if (batch.length === 0) break;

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

    ctx.orm.transaction(() => {
      for (let i = 0; i < batch.length; i += 1) {
        const preparedRow = batch[i];
        if (preparedRow === undefined) continue;
        const index = start + i;
        // 逐行 savepoint：某行写题库/标签失败时只回滚这一行，不能留下半条题或
        // 把整个批次静默标成成功（此前 catch 只记录失败，但已写入的部分会提交）。
        const savepoint = `import_row_${batchIndex}_${i}`;
        ctx.raw.exec(`SAVEPOINT ${savepoint}`);
        try {
          const existingId = existingMap.get(preparedRow.fingerprint);
          const rowValues = toRowValues(preparedRow);
          const tagIds = ensureTags(ctx, preparedRow.dto.tags ?? []);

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
              const variant = makeKeepVariantFingerprint(ctx, preparedRow.fingerprint);
              const newId = randomUUID();
              ctx.orm
                .insert(questions)
                .values({
                  id: newId,
                  ...rowValues,
                  fingerprint: variant,
                  // keep 是新题副本，不能复用同一粉笔题目 id（唯一索引会冲突）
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
      processed: Math.min(start + batch.length, prepared.length),
      total: prepared.length,
      batch: batchIndex + 1,
      totalBatches
    });
  }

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
    processed: prepared.length,
    total: prepared.length,
    batch: totalBatches,
    totalBatches
  });
  return summary;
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
  return sorted.map((r) => {
    const cnt = ctx.orm
      .select({ id: questions.id })
      .from(questions)
      .where(eq(questions.importBatchId, r.id))
      .all().length;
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
  const rows = ctx.orm
    .select({ id: questions.id, fingerprint: questions.fingerprint, stem: questions.stem })
    .from(questions)
    .all();
  const groups = new Map<string, { ids: string[]; preview: string }>();
  for (const row of rows) {
    const list = groups.get(row.fingerprint);
    if (list !== undefined) {
      list.ids.push(row.id);
    } else {
      groups.set(row.fingerprint, { ids: [row.id], preview: row.stem.slice(0, 80) });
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
