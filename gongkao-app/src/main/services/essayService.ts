/**
 * services/essayService.ts — 申论草稿 / 作答 / 版本快照（提示词 8）。
 * 每次保存生成一个快照行（essay_drafts），支持版本列表与恢复。
 */
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { EssayDraft, EssayDraftMeta } from '@shared/types';
import type { DbContext } from '@main/db/client';
import { appKv, essayDrafts, questions, type EssayDraftRow } from '@main/db/schema';
import { KV_KEY_HIGHLIGHT_PREFIX } from '@shared/constants';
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

export function getHighlights(ctx: DbContext, questionId: string): MaterialHighlightRange[] {
  const rows = ctx.orm
    .select()
    .from(appKv)
    .where(eq(appKv.key, `${KV_KEY_HIGHLIGHT_PREFIX}${questionId}`))
    .all();
  const row = rows[0];
  if (row === undefined) return [];
  try {
    const parsed: unknown = JSON.parse(row.value);
    if (isHighlightArray(parsed)) return parsed;
  } catch (error) {
    console.warn('[essay] highlights parse failed:', error);
  }
  return [];
}

export function saveHighlights(ctx: DbContext, questionId: string, highlights: MaterialHighlightRange[]): void {
  const store: HighlightStore = { highlights };
  const key = `${KV_KEY_HIGHLIGHT_PREFIX}${questionId}`;
  const value = JSON.stringify(store);
  ctx.orm
    .insert(appKv)
    .values({ key, value, updatedAt: Date.now() })
    .onConflictDoUpdate({ set: { value, updatedAt: Date.now() }, target: appKv.key })
    .run();
}
