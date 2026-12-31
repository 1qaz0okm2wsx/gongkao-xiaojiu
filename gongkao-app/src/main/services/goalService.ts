/**
 * services/goalService.ts — 学习目标与统计快照（粉笔「我的 vs 目标」体系的后端支撑）。
 *
 * - study_goals 单行表：目标总分 + 各模块目标正确率 + 考试日期（upsert 语义）。
 * - stats_snapshots：每次交卷写入一行快照（预测分/累计答题数/模块正确率向量），
 *   预测分趋势图直接读快照时间序列，不再现算 answer_records 全表。
 */
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type {
  ModuleGoalGap,
  SaveStudyGoalReq,
  ScoreTrendPoint,
  StudyGoal
} from '@shared/types';
import { DEFAULT_MODULE_TARGETS, XINGCE_MODULES } from '@shared/types';
import type { DbContext } from '@main/db/client';
import { statsSnapshots, studyGoals } from '@main/db/schema';
import { queryAll, queryOne } from '@main/db/sql';

const GOAL_ROW_ID = 'default';
const DAY_MS = 86_400_000;

/** F-4：与 analytics.ts 的 cutoffFor 同口径（days 缺省/<=0 = 全量） */
function cutoffFor(days: number | undefined): number {
  return days !== undefined && days > 0 ? Date.now() - days * DAY_MS : 0;
}

/** 读取学习目标；从未设置时返回默认值（粉笔观察值） */
export function getStudyGoal(ctx: DbContext): StudyGoal {
  const rows = ctx.orm.select().from(studyGoals).where(eq(studyGoals.id, GOAL_ROW_ID)).all();
  const row = rows[0];
  if (row === undefined) {
    return {
      targetScore: 70,
      moduleTargets: { ...DEFAULT_MODULE_TARGETS },
      examDate: null,
      updatedAt: 0
    };
  }
  return {
    targetScore: row.targetScore,
    moduleTargets: row.moduleTargets ?? {},
    examDate: row.examDate ?? null,
    updatedAt: row.updatedAt
  };
}

/** 保存学习目标（upsert 单行）；返回保存后的完整目标 */
export function saveStudyGoal(ctx: DbContext, req: SaveStudyGoalReq): StudyGoal {
  const now = Date.now();
  const existing = ctx.orm.select().from(studyGoals).where(eq(studyGoals.id, GOAL_ROW_ID)).all();
  if (existing[0] !== undefined) {
    ctx.orm
      .update(studyGoals)
      .set({
        targetScore: req.targetScore,
        moduleTargets: req.moduleTargets,
        examDate: req.examDate,
        updatedAt: now
      })
      .where(eq(studyGoals.id, GOAL_ROW_ID))
      .run();
  } else {
    ctx.orm
      .insert(studyGoals)
      .values({
        id: GOAL_ROW_ID,
        targetScore: req.targetScore,
        moduleTargets: req.moduleTargets,
        examDate: req.examDate,
        createdAt: now,
        updatedAt: now
      })
      .run();
  }
  return getStudyGoal(ctx);
}

interface ModuleAccRow {
  module: string;
  answered: number;
  correct: number | null;
}

interface ModuleBankRow {
  module: string;
  total: number;
}

/**
 * 我的 vs 目标 达成分析（粉笔用户报告页右侧知识树的数据源）：
 * 逐模块给出目标正确率、我的正确率、差距、已做/总题量。
 */
export function moduleGoalGaps(ctx: DbContext, days?: number): ModuleGoalGap[] {
  const goal = getStudyGoal(ctx);

  // F-4：days 时间窗作用于 answered_at（与 moduleSummary / heatmap 等分析通道同口径）；
  // totalInBank 是题库静态总量，不随窗口变化。
  const accRows = queryAll<ModuleAccRow>(
    ctx.raw,
    `SELECT q.module AS module, COUNT(*) AS answered, SUM(ar.is_correct) AS correct
     FROM answer_records ar JOIN questions q ON q.id = ar.question_id
     WHERE ar.is_correct IS NOT NULL AND ar.answered_at >= ?
     GROUP BY q.module`,
    [cutoffFor(days)]
  );
  const bankRows = queryAll<ModuleBankRow>(
    ctx.raw,
    'SELECT module AS module, COUNT(*) AS total FROM questions GROUP BY module'
  );
  const accByModule = new Map(accRows.map((r) => [r.module, r] as const));
  const bankByModule = new Map(bankRows.map((r) => [r.module, r.total] as const));

  // F-8：只返回 6 个行测模块。申论为主观题、不自动判分也无 DEFAULT_MODULE_TARGETS，
  // 旧实现用 0.65 兜底给 5 个申论模块伪造「目标 65% / 我的 0% / 差距 65%」假数据。
  return XINGCE_MODULES.map((module) => {
    const acc = accByModule.get(module);
    const answered = acc?.answered ?? 0;
    const correct = acc?.correct ?? 0;
    const myAccuracy = answered > 0 ? correct / answered : 0;
    const targetAccuracy =
      goal.moduleTargets[module] ?? DEFAULT_MODULE_TARGETS[module] ?? 0.65;
    return {
      module,
      targetAccuracy,
      myAccuracy,
      gap: targetAccuracy - myAccuracy,
      answered,
      totalInBank: bankByModule.get(module) ?? 0
    };
  });
}

/* ============================== 统计快照 ============================== */

interface SnapshotRowRaw {
  id: string;
  kind: string;
  score_estimate: number;
  total_answers: number;
  total_correct: number;
  session_id: string | null;
  session_score: number | null;
  captured_at: number;
}

/**
 * 交卷时写入统计快照（在 finishSession 内调用，同事务外但同连接）：
 * 记录当时的预测分、累计答题量、模块正确率向量。
 */
export function captureSessionEndSnapshot(
  ctx: DbContext,
  sessionId: string,
  sessionScore: number
): void {
  // 全局口径：所有有判分的作答
  const agg = queryOne<{ answered: number; correct: number | null }>(
    ctx.raw,
    `SELECT COUNT(*) AS answered, SUM(is_correct) AS correct FROM answer_records WHERE is_correct IS NOT NULL`
  );
  const totalAnswers = agg?.answered ?? 0;
  const totalCorrect = agg?.correct ?? 0;
  const scoreEstimate = totalAnswers > 0 ? Math.round((totalCorrect / totalAnswers) * 100) : 0;

  // 模块正确率向量（供趋势对比与 AI 诊断输入复用）
  const vectorRows = queryAll<ModuleAccRow>(
    ctx.raw,
    `SELECT q.module AS module, COUNT(*) AS answered, SUM(ar.is_correct) AS correct
     FROM answer_records ar JOIN questions q ON q.id = ar.question_id
     WHERE ar.is_correct IS NOT NULL
     GROUP BY q.module`
  );
  const moduleVector: Record<string, { accuracy: number; answered: number; correct: number }> = {};
  for (const r of vectorRows) {
    const correct = r.correct ?? 0;
    moduleVector[r.module] = {
      accuracy: r.answered > 0 ? correct / r.answered : 0,
      answered: r.answered,
      correct
    };
  }

  ctx.orm
    .insert(statsSnapshots)
    .values({
      id: randomUUID(),
      kind: 'session_end',
      scoreEstimate,
      totalAnswers,
      totalCorrect,
      sessionId,
      sessionScore,
      moduleVector,
      capturedAt: Date.now()
    })
    .run();
}

/** 预测分趋势（按时间升序；limit 默认最近 100 点；F-4：days = 最近 N 天内交卷的场次） */
export function scoreTrend(ctx: DbContext, limit = 100, days?: number): ScoreTrendPoint[] {
  // 先按时间倒序取「最近 N 条」，再在外层升序输出为趋势曲线。
  // 旧实现是 ASC LIMIT N —— 超过 N 次交卷后永远只显示最早 N 场，最近的练习不再出现。
  // F-4：快照表唯一时间轴是 captured_at（交卷时刻）；先按时间窗过滤再 LIMIT。
  const rows = queryAll<SnapshotRowRaw>(
    ctx.raw,
    `SELECT * FROM (
       SELECT * FROM stats_snapshots WHERE kind = 'session_end' AND captured_at >= ?
       ORDER BY captured_at DESC, id DESC LIMIT ?
     ) ORDER BY captured_at ASC`,
    [cutoffFor(days), Math.max(1, Math.min(1000, limit))]
  );
  return rows.map((r) => ({
    capturedAt: r.captured_at,
    scoreEstimate: r.score_estimate,
    totalAnswers: r.total_answers,
    sessionScore: r.session_score
  }));
}
