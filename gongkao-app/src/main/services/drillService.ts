/**
 * services/drillService.ts — 专题练习（提示词 7）。
 * 规则模式（默认）：按薄弱知识点优先抽取 10–20 题；
 * AI 增强模式：LLM 从候选题池中选择，失败时自动回退规则模式。
 */
import { randomUUID } from 'node:crypto';
import { inArray } from 'drizzle-orm';
import { DRILL_MAX_QUESTIONS, DRILL_MIN_QUESTIONS } from '@shared/constants';
import type { ExamModule, SpecialDrill } from '@shared/types';
import type { DbContext } from '@main/db/client';
import { questions, paperQuestions, specialDrills } from '@main/db/schema';
import { ATTEMPTED_SQL, queryAll } from '@main/db/sql';
import { moduleSummary, weaknessInputs } from './analytics';
import { optimizeDrillSelection } from './aiService';
import { rowToQuestion } from './questionService';

export interface GenerateDrillInput {
  targetModule: ExamModule;
  subModules?: string[] | undefined;
  count: number;
  useAi: boolean;
  /** 出题范围：all=全部；undone=仅未做；wrong=仅错题（最近一次作答错误） */
  answerScope?: 'all' | 'undone' | 'wrong' | undefined;
}

/** 规则模式：薄弱知识点（正确率低）优先，不足时按题库顺序补充；约束未满足时返回 warnings */
export function generateDrill(
  ctx: DbContext,
  input: GenerateDrillInput,
  options: { persist?: boolean } = {}
): { drill: SpecialDrill; warnings: string[] } {
  const count = Math.min(Math.max(input.count, DRILL_MIN_QUESTIONS), DRILL_MAX_QUESTIONS);

  // 候选池：目标模块的「专题题」——排除任何属于历年试卷的题目。
  // 历年试卷题目只能从「历年试卷」按卷练习，不能混入专题练习。
  const paperQuestionIds = new Set(
    ctx.orm
      .select({ id: paperQuestions.questionId })
      .from(paperQuestions)
      .all()
      .map((row) => row.id)
  );
  const fullPool = ctx.orm
    .select()
    .from(questions)
    .all()
    .filter((q) => q.module === input.targetModule && !paperQuestionIds.has(q.id));

  // 出题范围过滤（粉笔自定义刷题面板的"仅未做/仅错题"）：
  // 口径 = 有实际作答记录才算"做过"——仅浏览未作答的记录不计；最近一次作答错误即错题。
  // 走 question_latest_outcome 物化表（已按 ATTEMPTED_SQL 口径预筛，且带索引）。
  const warnings: string[] = [];
  let pool = fullPool;
  if (input.answerScope === 'undone' || input.answerScope === 'wrong') {
    const rows = queryAll<{ question_id: string; is_correct: number | null }>(
      ctx.raw,
      'SELECT question_id, is_correct FROM question_latest_outcome'
    );
    const lastByQ = new Map<string, number | null>();
    for (const r of rows) lastByQ.set(r.question_id, r.is_correct);
    pool = fullPool.filter((q) => {
      const last = lastByQ.get(q.id);
      if (input.answerScope === 'undone') return last === undefined;
      return last === 0;
    });
    if (pool.length === 0) {
      pool = fullPool;
      warnings.push(
        input.answerScope === 'undone' ? '没有未做过的题，已回退全部题池' : '没有做错的题，已回退全部题池'
      );
    }
  }

  // 知识点正确率（来自 answer_records 聚合）
  const heat = new Map<string, number>(); // subModule -> accuracy
  const heatRows = queryAll<{ sub_module: string; answered: number; correct: number }>(
    ctx.raw,
    `SELECT q.sub_module AS sub_module, COUNT(*) AS answered, SUM(ar.is_correct) AS correct
     FROM answer_records ar JOIN questions q ON q.id = ar.question_id
     WHERE q.module = ? AND ar.is_correct IS NOT NULL AND q.sub_module != ''
     GROUP BY q.sub_module`,
    [input.targetModule]
  );
  for (const row of heatRows) {
    heat.set(row.sub_module, row.answered > 0 ? row.correct / row.answered : 0);
  }

  const targetSubs = new Set(input.subModules ?? []);
  const scored = pool
    .map((q) => ({
      row: q,
      priority: computePriority(q.subModule, heat, targetSubs)
    }))
    .sort((a, b) => a.priority - b.priority || b.row.difficulty - a.row.difficulty);

  const selected = scored.slice(0, Math.min(count, scored.length)).map((s) => s.row.id);

  // 约束未满足时的透明提示（不静默给少题）
  if (scored.length < count) {
    warnings.push(`模块题库仅有 ${scored.length} 题（目标 ${count} 题）`);
  }
  if (targetSubs.size > 0) {
    const hit = pool.filter((q) => targetSubs.has(q.subModule)).length;
    if (hit === 0) {
      warnings.push('指定知识点在题库中没有题目，已按薄弱优先从模块其他知识点抽取');
    } else if (hit < count) {
      warnings.push(`指定知识点仅命中 ${hit} 题（目标 ${count} 题），已从模块其他知识点补充`);
    }
  }

  const drill: SpecialDrill = {
    id: randomUUID(),
    title: `专题练习 · ${input.targetModule}${input.subModules && input.subModules.length > 0 ? `（${input.subModules.join('、')}）` : ''}`,
    targetModule: input.targetModule,
    targetTags: input.subModules ?? [],
    questionIds: selected,
    generatedBy: 'rule',
    status: 'pending',
    createdAt: Date.now()
  };
  if (options.persist !== false) insertDrill(ctx, drill);
  return { drill, warnings };
}

function computePriority(
  subModule: string,
  heat: ReadonlyMap<string, number>,
  targetSubs: ReadonlySet<string>
): number {
  // 越小越优先：命中指定知识点优先，其次按正确率升序，无数据视为 0.5
  let score = 2;
  if (targetSubs.size > 0 && targetSubs.has(subModule)) score -= 1;
  const acc = heat.get(subModule);
  if (acc !== undefined) score += acc; // 0–1
  else score += 0.5;
  return score;
}

function insertDrill(ctx: DbContext, drill: SpecialDrill): void {
  ctx.orm
    .insert(specialDrills)
    .values({
      id: drill.id,
      title: drill.title,
      targetModule: drill.targetModule,
      targetTags: drill.targetTags,
      questionIds: drill.questionIds,
      generatedBy: drill.generatedBy,
      status: drill.status,
      createdAt: drill.createdAt
    })
    .run();
}

/** AI 增强模式：规则候选 -> LLM 重选 -> 失败回退规则结果 */
export async function generateDrillWithAi(ctx: DbContext, input: GenerateDrillInput): Promise<{ drill: SpecialDrill; warnings: string[]; degraded: boolean; message: string | null }> {
  const { drill: ruleDrill, warnings } = generateDrill(ctx, input, { persist: false });
  const pool = ctx.orm
    .select()
    .from(questions)
    .where(inArray(questions.id, ruleDrill.questionIds.length > 0 ? ruleDrill.questionIds : ['']))
    .all();
  if (pool.length === 0) {
    insertDrill(ctx, ruleDrill);
    return { drill: ruleDrill, warnings, degraded: true, message: '候选题池为空' };
  }

  const summaries = moduleSummary(ctx, undefined);
  const weakSubs = weaknessInputs(summaries)
    .filter((w) => w.module === input.targetModule)
    .map((w) => w.module);

  const result = await optimizeDrillSelection(
    ctx,
    input.targetModule,
    weakSubs,
    pool.map((q) => ({
      id: q.id,
      subModule: q.subModule,
      difficulty: q.difficulty,
      stemPreview: q.stem.slice(0, 80)
    }))
  );

  if (result.ok && result.selectedIds.length > 0) {
    const aiDrill: SpecialDrill = {
      ...ruleDrill,
      id: randomUUID(),
      questionIds: result.selectedIds,
      generatedBy: 'ai',
      title: `${ruleDrill.title}（AI 优化）`
    };
    // 规则候选这次没有落库：AI 成功与降级都只插入一条最终记录，id 保持一致。
    const finalDrill = { ...aiDrill, id: ruleDrill.id };
    insertDrill(ctx, finalDrill);
    return { drill: finalDrill, warnings, degraded: false, message: null };
  }
  insertDrill(ctx, ruleDrill);
  return {
    drill: ruleDrill,
    warnings,
    degraded: true,
    message: result.error ?? 'AI 优化不可用，已回退规则模式'
  };
}

export function listDrills(ctx: DbContext): SpecialDrill[] {
  const rows = ctx.orm.select().from(specialDrills).all();
  // 已做题数：有实际作答记录的题（对齐粉笔专题卡进度副标题；仅浏览未作答不计）
  const answeredRows = queryAll<{ question_id: string }>(
    ctx.raw,
    `SELECT DISTINCT question_id FROM answer_records WHERE ${ATTEMPTED_SQL}`
  );
  const answeredSet = new Set(answeredRows.map((r) => r.question_id));
  return rows
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((r) => ({
      id: r.id,
      title: r.title,
      targetModule: r.targetModule ?? null,
      targetTags: r.targetTags,
      questionIds: r.questionIds,
      generatedBy: r.generatedBy,
      status: r.status,
      createdAt: r.createdAt,
      answeredCount: r.questionIds.filter((id) => answeredSet.has(id)).length
    }));
}

export function getDrill(ctx: DbContext, id: string): { drill: SpecialDrill; questionIds: string[] } | null {
  const rows = ctx.orm.select().from(specialDrills).where(inArray(specialDrills.id, [id])).all();
  const row = rows[0];
  if (row === undefined) return null;
  return {
    drill: {
      id: row.id,
      title: row.title,
      targetModule: row.targetModule ?? null,
      targetTags: row.targetTags,
      questionIds: row.questionIds,
      generatedBy: row.generatedBy,
      status: row.status,
      createdAt: row.createdAt
    },
    questionIds: row.questionIds
  };
}

export function updateDrillStatus(ctx: DbContext, id: string, status: SpecialDrill['status']): void {
  ctx.orm
    .update(specialDrills)
    .set({ status })
    .where(inArray(specialDrills.id, [id]))
    .run();
}

export function deleteDrill(ctx: DbContext, id: string): void {
  ctx.orm.delete(specialDrills).where(inArray(specialDrills.id, [id])).run();
}

/** 题目完整对象供练习会话使用 */
export function loadQuestionsByIds(ctx: DbContext, ids: readonly string[]) {
  return ctx.orm.select().from(questions).where(inArray(questions.id, [...ids])).all().map((r) => rowToQuestion(r));
}
