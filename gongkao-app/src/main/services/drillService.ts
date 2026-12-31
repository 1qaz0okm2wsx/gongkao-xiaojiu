/**
 * services/drillService.ts — 专题练习（提示词 7）。
 * 规则模式（默认）：按薄弱知识点优先抽取 10–20 题；
 * AI 增强模式：LLM 从候选题池中选择，失败时自动回退规则模式。
 */
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  DRILL_AI_CANDIDATE_LIMIT,
  DRILL_MAX_QUESTIONS,
  DRILL_MIN_QUESTIONS
} from '@shared/constants';
import type { ExamModule, SpecialDrill } from '@shared/types';
import type { DbContext } from '@main/db/client';
import { questions, specialDrills } from '@main/db/schema';
import { ATTEMPTED_SQL, queryAll } from '@main/db/sql';
import { subModuleHeatmap } from './analytics';
import { optimizeDrillSelection } from './aiService';

type QuestionRow = typeof questions.$inferSelect;

export interface GenerateDrillInput {
  targetModule: ExamModule;
  subModules?: string[] | undefined;
  count: number;
  useAi: boolean;
  /** 出题范围：all=全部；undone=仅未做；wrong=仅错题（最近一次作答错误） */
  answerScope?: 'all' | 'undone' | 'wrong' | undefined;
}

function clampDrillCount(count: number): number {
  return Math.min(Math.max(count, DRILL_MIN_QUESTIONS), DRILL_MAX_QUESTIONS);
}

/**
 * 构建规则候选池（按薄弱优先排序，不裁剪到题量）：
 * - 规则模式：切片前 count 题；
 * - AI 模式（F-6）：取前 DRILL_AI_CANDIDATE_LIMIT 题作为 LLM 候选池，而非规则已选出的 10–20 题，
 *   否则 AI 只能删减/重排规则结果、看不到被规则淘汰的候选。
 */
function buildDrillCandidates(
  ctx: DbContext,
  input: GenerateDrillInput
): { scored: Array<{ row: QuestionRow; priority: number }>; warnings: string[] } {
  const warnings: string[] = [];
  // 候选池：目标模块的「专题题」——排除任何属于历年试卷的题目。
  // 历年试卷题目只能从「历年试卷」按卷练习，不能混入专题练习。
  // P2-33：排除/出题范围过滤全部下推到 SQL（旧实现先把整张 questions / paper_questions /
  // question_latest_outcome 读进内存再用 JS 过滤）。
  const conditions = [
    eq(questions.module, input.targetModule),
    sql`NOT EXISTS (SELECT 1 FROM paper_questions pq WHERE pq.question_id = ${questions.id})`
  ];
  const scope = input.answerScope;
  const scoped =
    scope === 'undone'
      ? sql`NOT EXISTS (SELECT 1 FROM question_latest_outcome o WHERE o.question_id = ${questions.id})`
      : scope === 'wrong'
        ? sql`EXISTS (SELECT 1 FROM question_latest_outcome o WHERE o.question_id = ${questions.id} AND o.is_correct = 0)`
        : null;
  let pool: QuestionRow[] =
    scoped === null
      ? ctx.orm
          .select()
          .from(questions)
          .where(and(...conditions))
          .all()
      : ctx.orm
          .select()
          .from(questions)
          .where(and(...conditions, scoped))
          .all();

  if ((scope === 'undone' || scope === 'wrong') && pool.length === 0) {
    pool = ctx.orm
      .select()
      .from(questions)
      .where(and(...conditions))
      .all();
    warnings.push(
      scope === 'undone' ? '没有未做过的题，已回退全部题池' : '没有做错的题，已回退全部题池'
    );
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
    .sort(
      // P2-35：主键是薄弱优先级（computePriority 越小越薄弱优先）；难度降序仅作同优先级内的
      // 次级排序（同薄弱度先出难题），不是「按难度降序排序」。
      (a, b) => a.priority - b.priority || b.row.difficulty - a.row.difficulty
    );
  return { scored, warnings };
}

function buildRuleDrill(
  input: GenerateDrillInput,
  count: number,
  scored: ReadonlyArray<{ row: QuestionRow; priority: number }>,
  baseWarnings: string[]
): { drill: SpecialDrill; warnings: string[] } {
  const warnings = [...baseWarnings];
  const selected = scored.slice(0, Math.min(count, scored.length)).map((s) => s.row.id);
  const pool = scored.map((s) => s.row);

  // 约束未满足时的透明提示（不静默给少题）
  if (scored.length < count) {
    warnings.push(`模块题库仅有 ${scored.length} 题（目标 ${count} 题）`);
  }
  const targetSubs = new Set(input.subModules ?? []);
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

/** 规则模式：薄弱知识点（正确率低）优先，不足时按题库顺序补充；约束未满足时返回 warnings */
export function generateDrill(
  ctx: DbContext,
  input: GenerateDrillInput,
  options: { persist?: boolean } = {}
): { drill: SpecialDrill; warnings: string[] } {
  const count = clampDrillCount(input.count);
  const { scored, warnings } = buildDrillCandidates(ctx, input);
  const built = buildRuleDrill(input, count, scored, warnings);
  if (options.persist !== false) insertDrill(ctx, built.drill);
  return built;
}

/** AI 增强模式：扩大候选池 -> LLM 重选 -> 失败回退规则结果 */
export async function generateDrillWithAi(ctx: DbContext, input: GenerateDrillInput): Promise<{ drill: SpecialDrill; warnings: string[]; degraded: boolean; message: string | null }> {
  const count = clampDrillCount(input.count);
  const { scored, warnings: candidateWarnings } = buildDrillCandidates(ctx, input);
  const { drill: ruleDrill, warnings } = buildRuleDrill(input, count, scored, candidateWarnings);
  // F-6：AI 候选池 = 按薄弱优先排序的前 DRILL_AI_CANDIDATE_LIMIT 题（而不是规则已选出的 10–20 题），
  // 这样被规则淘汰的题（例如规则按题量截断在后面的题）也在 AI 视野内。
  const aiCandidates = scored.slice(0, DRILL_AI_CANDIDATE_LIMIT).map((s) => s.row);
  if (aiCandidates.length === 0) {
    insertDrill(ctx, ruleDrill);
    return { drill: ruleDrill, warnings, degraded: true, message: '候选题池为空' };
  }

  // F-6：薄弱知识点必须来自真实的 subModule 统计（旧实现用 weaknessInputs 的模块名，如 “verbal”
  // 被当作「薄弱知识点」写进 prompt，AI 拿不到真实知识点）。
  const heatmap = subModuleHeatmap(ctx, undefined);
  const heatRow = heatmap.find((row) => row.module === input.targetModule);
  const weakFromHeat = (heatRow?.cells ?? [])
    .filter((cell) => cell.answered > 0)
    .sort((a, b) => a.accuracy - b.accuracy || b.answered - a.answered)
    .slice(0, 5)
    .map((cell) => cell.subModule);
  const weakSubs = [...new Set([...(input.subModules ?? []), ...weakFromHeat])];

  const result = await optimizeDrillSelection(
    ctx,
    input.targetModule,
    weakSubs,
    aiCandidates.map((q) => ({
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
