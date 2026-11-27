/**
 * services/essayService.ts — 申论草稿 / 作答 / 版本快照（提示词 8）。
 * 每次保存生成一个快照行（essay_drafts），支持版本列表与恢复。
 */
import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import type { EssayDraft, EssayDraftMeta } from '@shared/types';
import type { DbContext } from '@main/db/client';
import { appKv, essayDrafts, questions, type EssayDraftRow } from '@main/db/schema';
import { KV_KEY_HIGHLIGHT_PREFIX } from '@shared/constants';
import { queryAll, queryOne } from '@main/db/sql';
import type { MaterialHighlightRange } from '@shared/types';
import { evaluateEssay } from './aiService';
import type { AiExplainRes } from '@shared/types';

function rowToDraft(row: EssayDraftRow): EssayDraft {
  return {
    id: row.id,
    questionId: row.questionId,
    draftContent: row.draftContent,
    aiFeedback: row.aiFeedback ?? null,
    selfAssessmentScore: row.selfAssessmentScore ?? null,
    createdAt: row.createdAt
  };
}

/** 保存快照：每次调用插入新行（版本历史） */
export function saveDraft(
  ctx: DbContext,
  questionId: string,
  draftContent: string,
  selfAssessmentScore: number | undefined
): string {
  const exists = ctx.orm
    .select({ id: questions.id })
    .from(questions)
    .where(eq(questions.id, questionId))
    .all();
  if (exists.length === 0) throw new Error(`申论题目不存在: ${questionId}`);

  const id = randomUUID();
  ctx.orm
    .insert(essayDrafts)
    .values({
      id,
      questionId,
      draftContent,
      selfAssessmentScore: selfAssessmentScore ?? null,
      createdAt: Date.now()
    })
    .run();
  return id;
}

export function listDraftMetas(ctx: DbContext, questionId: string): EssayDraftMeta[] {
  const rows = ctx.orm
    .select()
    .from(essayDrafts)
    .where(eq(essayDrafts.questionId, questionId))
    .all();
  return rows
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((r) => ({
      id: r.id,
      questionId: r.questionId,
      contentLength: r.draftContent.length,
      selfAssessmentScore: r.selfAssessmentScore ?? null,
      hasAiFeedback: r.aiFeedback !== null && r.aiFeedback.length > 0,
      createdAt: r.createdAt
    }));
}

export function getDraft(ctx: DbContext, id: string): EssayDraft | null {
  const rows = ctx.orm.select().from(essayDrafts).where(eq(essayDrafts.id, id)).all();
  const row = rows[0];
  return row !== undefined ? rowToDraft(row) : null;
}

/** AI 评估：调用 LLM 并把反馈写回对应草稿行（ai_feedback 字段） */
export async function evaluateDraft(ctx: DbContext, draftId: string): Promise<AiExplainRes> {
  const rows = ctx.orm.select().from(essayDrafts).where(eq(essayDrafts.id, draftId)).all();
  const draft = rows[0];
  if (draft === undefined) throw new Error(`草稿不存在: ${draftId}`);
  const qRows = ctx.orm
    .select()
    .from(questions)
    .where(eq(questions.id, draft.questionId))
    .all();
  const question = qRows[0];
  if (question === undefined) throw new Error(`题目不存在: ${draft.questionId}`);

  const result = await evaluateEssay(
    ctx,
    {
      id: question.id,
      type: question.type,
      stem: question.stem,
      options: question.options ?? null,
      correctAnswer: question.correctAnswer,
      explanation: question.explanation,
      module: question.module,
      subModule: question.subModule,
      difficulty: question.difficulty,
      source: question.source,
      year: question.year ?? null,
      hasImages: question.hasImages,
      imageCount: question.imageCount,
      cognitiveLevel: question.cognitiveLevel ?? null,
      material: question.material ?? null,
      groupId: question.groupId ?? null,
      fingerprint: question.fingerprint,
      tags: [],
      createdAt: question.createdAt,
      updatedAt: question.updatedAt
    },
    draft.draftContent
  );

  if (result.ok) {
    ctx.orm
      .update(essayDrafts)
      .set({ aiFeedback: result.markdown })
      .where(eq(essayDrafts.id, draftId))
      .run();
  }
  return result;
}

/* ============ 材料高亮（存储在 app_kv，键 essay:highlights:{questionId}） ============ */

interface HighlightStore {
  highlights: MaterialHighlightRange[];
}

function isHighlightArray(value: unknown): value is MaterialHighlightRange[] {
  if (!Array.isArray(value)) return false;
  return value.every(
    (v) =>
      typeof v === 'object' &&
      v !== null &&
      typeof (v as Record<string, unknown>)['paragraphIndex'] === 'number' &&
      typeof (v as Record<string, unknown>)['start'] === 'number' &&
      typeof (v as Record<string, unknown>)['end'] === 'number'
  );
}

/**
 * 计算高亮的存储键。
 *
 * 关键语义：高亮标注的是**材料**，而材料在题组内是共享的（同一 groupId 的多道题共用一份材料）。
 * 早先按 `questionId` 存，导致两个真实缺陷：
 *  1) 题组内第 1 题划的高亮，切到第 2 题就看不见（同材料不同键）；
 *  2) 删掉组内某一题会连带删掉高亮，同组其他题的材料标注全丢。
 * 因此：**属于题组的高亮按 groupId 归一化存储**；没有题组的题仍按 questionId 存。
 */
function highlightKeyFor(ctx: DbContext, questionId: string): string {
  const row = queryOne<{ group_id: string | null }>(
    ctx.raw,
    'SELECT group_id FROM questions WHERE id = ?',
    [questionId]
  );
  const groupId = row?.group_id ?? null;
  const scope = groupId !== null && groupId !== '' ? `group:${groupId}` : questionId;
  return `${KV_KEY_HIGHLIGHT_PREFIX}${scope}`;
}

export function getHighlights(ctx: DbContext, questionId: string): MaterialHighlightRange[] {
  const primaryKey = highlightKeyFor(ctx, questionId);
  const primary = readHighlightsByKey(ctx, primaryKey);
  if (primary !== null) return primary;

  // 兼容题组归一化之前的旧键 essay:highlights:{questionId}：
  // 读到旧数据后顺手迁移到 group 键并删除旧键，避免升级后已划线内容「消失」。
  const legacyKey = `${KV_KEY_HIGHLIGHT_PREFIX}${questionId}`;
  if (legacyKey === primaryKey) return [];
  const legacy = readHighlightsByKey(ctx, legacyKey);
  if (legacy === null) return [];
  saveHighlights(ctx, questionId, legacy);
  ctx.orm.delete(appKv).where(eq(appKv.key, legacyKey)).run();
  return legacy;
}

/** 读取并解析某个 key 的高亮；null = 键不存在或内容无法解析，[] = 存在且为空（用户主动清空） */
function readHighlightsByKey(ctx: DbContext, key: string): MaterialHighlightRange[] | null {
  const rows = ctx.orm.select().from(appKv).where(eq(appKv.key, key)).all();
  const row = rows[0];
  if (row === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(row.value);
    // 存储形态是 { highlights: [...] }。早期实现误按「裸数组」校验，
    // 导致高亮保存后永远读不出来（材料标注功能实际从未生效）——此处两种形态都接受。
    if (isHighlightArray(parsed)) return parsed;
    if (typeof parsed === 'object' && parsed !== null) {
      const inner = (parsed as Record<string, unknown>)['highlights'];
      if (isHighlightArray(inner)) return inner;
    }
  } catch (error) {
    console.warn('[essay] highlights parse failed:', error);
  }
  return null;
}

export function saveHighlights(ctx: DbContext, questionId: string, highlights: MaterialHighlightRange[]): void {
  const store: HighlightStore = { highlights };
  const key = highlightKeyFor(ctx, questionId);
  const value = JSON.stringify(store);
  ctx.orm
    .insert(appKv)
    .values({ key, value, updatedAt: Date.now() })
    .onConflictDoUpdate({ set: { value, updatedAt: Date.now() }, target: appKv.key })
    .run();
}

/**
 * 清理已删除题目的材料高亮键（app_kv: essay:highlights:*）。
 * 高亮是软引用（app_kv 无外键），删题后必须显式清理，否则成为永久垃圾键。
 *
 * 注意「题组归一化」：题目属于题组时高亮存在 group 键下，删掉组内**某一题**不能删该键
 * （同组其他题还要用）；只有组内**最后一题**被删时，group 键才该清理。
 */
export function deleteHighlightsForQuestions(ctx: DbContext, questionIds: readonly string[]): void {
  if (questionIds.length === 0) return;
  // 取出被删题的题组归属（在题目删除之前调用，否则查不到）
  const placeholders = questionIds.map(() => '?').join(',');
  const rows = queryAll<{ id: string; group_id: string | null }>(
    ctx.raw,
    `SELECT id, group_id FROM questions WHERE id IN (${placeholders})`,
    [...questionIds]
  );

  const standaloneIds: string[] = [];
  const groupIds = new Set<string>();
  for (const r of rows) {
    if (r.group_id !== null && r.group_id !== '') groupIds.add(r.group_id);
    else standaloneIds.push(r.id);
  }

  // 1) 无题组的题：直接删它自己的键
  if (standaloneIds.length > 0) {
    ctx.orm
      .delete(appKv)
      .where(inArray(appKv.key, standaloneIds.map((qid) => `${KV_KEY_HIGHLIGHT_PREFIX}${qid}`)))
      .run();
  }

  // 2) 题组：仅当「组内剩余题目为 0」时才删 group 键
  for (const gid of groupIds) {
    const remaining = queryOne<{ c: number }>(
      ctx.raw,
      `SELECT COUNT(*) AS c FROM questions WHERE group_id = ? AND id NOT IN (${placeholders})`,
      [gid, ...questionIds]
    );
    if ((remaining?.c ?? 0) === 0) {
      ctx.orm.delete(appKv).where(eq(appKv.key, `${KV_KEY_HIGHLIGHT_PREFIX}group:${gid}`)).run();
    }
  }
}
