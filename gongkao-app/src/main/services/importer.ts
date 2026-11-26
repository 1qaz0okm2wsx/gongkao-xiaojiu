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
import { questions, questionTags, tags } from '@main/db/schema';
import { computeFingerprint } from './fingerprint';
import { normalizeChoiceAnswer } from './grade';

/** 单条待入库数据（含指纹） */
interface PreparedRow {
  dto: QuestionImportDto;
  fingerprint: string;
}

export function prepareRows(dtos: readonly QuestionImportDto[]): PreparedRow[] {
  return dtos.map((dto) => ({ dto, fingerprint: computeFingerprint(dto.stem) }));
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
  cognitiveLevel: QuestionImportDto['cognitiveLevel'];
  material: string | null;
  groupId: string | null;
  fingerprint: string;
} {
  const { dto } = prepared;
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

/**
 * 执行导入：分批查重 + 写库 + 打标签。
 * 每批在一个事务内完成，失败仅影响该批，已完成的批次保留。
 */
export function executeImport(
  ctx: DbContext,
  dtos: readonly QuestionImportDto[],
  strategy: ImportStrategy,
  onProgress: ProgressCallback | null
): ImportSummary {
  const prepared = prepareRows(dtos);
  const summary: ImportSummary = { imported: 0, skipped: 0, overwritten: 0, kept: 0, failed: [] };
  const totalBatches = Math.max(1, Math.ceil(prepared.length / IMPORT_BATCH_SIZE));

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
        try {
          const existingId = existingMap.get(preparedRow.fingerprint);
          const rowValues = toRowValues(preparedRow);
          const tagIds = ensureTags(ctx, preparedRow.dto.tags ?? []);

          if (existingId !== undefined) {
            if (strategy === 'skip') {
              summary.skipped += 1;
            } else if (strategy === 'overwrite') {
              ctx.orm
                .update(questions)
                .set({ ...rowValues, updatedAt: Date.now() })
                .where(eq(questions.id, existingId))
                .run();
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
              .values({ id: newId, ...rowValues, createdAt: Date.now(), updatedAt: Date.now() })
              .run();
            linkTags(ctx, newId, tagIds);
            summary.imported += 1;
          }
        } catch (error) {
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

  onProgress?.({
    phase: 'done',
    processed: prepared.length,
    total: prepared.length,
    batch: totalBatches,
    totalBatches
  });
  return summary;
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
