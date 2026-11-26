/**
 * services/sessionService.ts — 练习会话与逐题作答（提示词 4）。
 *
 * - 作答按题增量写入 answer_records（崩溃不丢数据），同一会话同一题 upsert。
 * - is_correct 由主进程判分（不信任渲染进程）。
 * - 交卷时总用时以主进程时间校正（防止前端篡改）。
 */
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type {
  ComposeConfig,
  PageRes,
  PracticeSession,
  PracticeSessionSummary,
  Question,
  SessionFinishRes,
  SaveAnswerReq
} from '@shared/types';
import { MIN_COUNTDOWN_SECONDS } from '@shared/constants';
import { COMPOSE_MODES } from '@shared/types';
import type { DbContext } from '@main/db/client';
import {
  answerRecords,
  practiceSessions,
  questions,
  type AnswerRecordRow,
  type PracticeSessionRow,
  type QuestionRow
} from '@main/db/schema';
import { gradeAnswer } from './grade';
import { rowToQuestion } from './questionService';
import { ATTEMPTED_SQL, queryAll, queryOne } from '@main/db/sql';
import { hasAnswerValue } from '@shared/text';
import type { SessionStartReq } from '@main/ipc/contract';

function isComposeMode(value: unknown): value is ComposeConfig['mode'] {
  return (
    typeof value === 'string' && (COMPOSE_MODES as readonly string[]).includes(value)
  );
}

function sessionRowToDomain(row: PracticeSessionRow): PracticeSession {
  return {
    id: row.id,
    mode: row.mode,
    title: row.title,
    paperConfig:
      row.paperConfig !== undefined && row.paperConfig !== null
        ? {
            mode: isComposeMode(row.paperConfig['mode'])
              ? row.paperConfig['mode']
              : COMPOSE_MODES[0], // 旧数据/异常数据兜底
            seed: typeof row.paperConfig['seed'] === 'number' ? row.paperConfig['seed'] : null,
            config: row.paperConfig
          }
        : null,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt ?? null,
    totalQuestions: row.totalQuestions,
    answeredCount: row.answeredCount,
    correctCount: row.correctCount,
    totalTimeSeconds: row.totalTimeSeconds,
    durationSeconds: row.durationSeconds ?? null
  };
}

function recordRowToView(row: AnswerRecordRow): {
  id: string;
  sessionId: string;
  questionId: string;
  userAnswer: string | string[] | null;
  isCorrect: boolean | null;
  timeSpentSeconds: number;
  errorReasonTag: string | null;
  markedUncertain: boolean;
  markedFavorite: boolean;
  redoCount: number;
  answeredAt: number;
} {
  return {
    id: row.id,
    sessionId: row.sessionId,
    questionId: row.questionId,
    userAnswer: row.userAnswer ?? null,
    isCorrect: row.isCorrect ?? null,
    timeSpentSeconds: row.timeSpentSeconds,
    errorReasonTag: row.errorReasonTag ?? null,
    markedUncertain: row.markedUncertain,
    markedFavorite: row.markedFavorite,
    redoCount: row.redoCount,
    answeredAt: row.answeredAt
  };
}

/** 开始会话：校验题目存在，写入会话行与题目顺序 */
export function startSession(
  ctx: DbContext,
  req: SessionStartReq
): { sessionId: string; startedAt: number } {
  const found = ctx.orm
    .select({ id: questions.id })
    .from(questions)
    .where(inArray(questions.id, req.questionIds))
    .all();
  if (found.length !== req.questionIds.length) {
    throw new Error(`部分题目不存在（请求 ${req.questionIds.length}，命中 ${found.length}）`);
  }

  const now = Date.now();
  const duration =
    req.durationSeconds !== undefined ? Math.max(MIN_COUNTDOWN_SECONDS, req.durationSeconds) : null;

  // 组卷参数快照：mode + seed + 完整配置
  const paperConfig: Record<string, unknown> | null =
    req.paperConfig !== undefined
      ? {
          mode: req.paperConfig.mode,
          seed: req.paperConfig.seed ?? null,
          config: req.paperConfig as unknown as Record<string, unknown>
        }
      : null;

  const id = randomUUID();
  ctx.orm
    .insert(practiceSessions)
    .values({
      id,
      mode: req.mode,
      title: req.title,
      paperConfig,
      questionIds: req.questionIds,
      startedAt: now,
      totalQuestions: req.questionIds.length,
      durationSeconds: duration
    })
    .run();
  return { sessionId: id, startedAt: now };
}

/** 保存单题作答（upsert），返回主进程判分结果 */
export function saveAnswer(
  ctx: DbContext,
  req: SaveAnswerReq
): {
  isCorrect: boolean | null;
  correctAnswer: string | string[];
  redoCount: number;
} {
  const qRows = ctx.orm.select().from(questions).where(eq(questions.id, req.questionId)).all();
  const question = qRows[0];
  if (question === undefined) throw new Error(`题目不存在: ${req.questionId}`);

  const sessionRows = ctx.orm
    .select()
    .from(practiceSessions)
    .where(eq(practiceSessions.id, req.sessionId))
    .all();
  const session = sessionRows[0];
  if (session === undefined) throw new Error(`会话不存在: ${req.sessionId}`);

  // 未作答（仅浏览后切走 / 空提交）：不判分、不存答案，只记录用时与标记。
  // 否则 gradeAnswer 对空答案返回 false，把没做过的题写成“答错”，
  // 污染错题池、模块正确率、薄弱诊断与「仅未做」筛选。
  const attempted = hasAnswerValue(req.userAnswer);
  const isCorrect = attempted
    ? gradeAnswer(question.type, req.userAnswer, question.correctAnswer, question.options)
    : null;
  const now = Date.now();
  // 写库统一为可变数组形态（readonly 数组仅是类型层面的约定）；未作答时存 NULL
  const userAnswerForDb: string | string[] | null = !attempted
    ? null
    : typeof req.userAnswer === 'string'
      ? req.userAnswer
      : [...(req.userAnswer ?? [])];

  // 二刷次数 = 历史会话中出现该题“实际作答”的会话数（不含当前会话；仅浏览不计）
  const redoRow = queryOne<{ c: number }>(
    ctx.raw,
    `SELECT COUNT(DISTINCT session_id) AS c FROM answer_records WHERE question_id = ? AND session_id != ? AND ${ATTEMPTED_SQL}`,
    [req.questionId, req.sessionId]
  );

  const existing = ctx.orm
    .select()
    .from(answerRecords)
    .where(
      and(eq(answerRecords.sessionId, req.sessionId), eq(answerRecords.questionId, req.questionId))
    )
    .all();

  if (existing[0] !== undefined) {
    ctx.orm
      .update(answerRecords)
      .set({
        userAnswer: userAnswerForDb,
        isCorrect,
        timeSpentSeconds: req.timeSpentSeconds,
        errorReasonTag: req.errorReasonTag,
        markedUncertain: req.markedUncertain,
        markedFavorite: req.markedFavorite,
        redoCount: redoRow?.c ?? 0,
        lastRedoAt: (redoRow?.c ?? 0) > 0 ? now : null,
        answeredAt: now
      })
      .where(eq(answerRecords.id, existing[0].id))
      .run();
  } else {
    ctx.orm
      .insert(answerRecords)
      .values({
        id: randomUUID(),
        sessionId: req.sessionId,
        questionId: req.questionId,
        userAnswer: userAnswerForDb ?? undefined,
        isCorrect,
        timeSpentSeconds: req.timeSpentSeconds,
        errorReasonTag: req.errorReasonTag,
        markedUncertain: req.markedUncertain,
        markedFavorite: req.markedFavorite,
        redoCount: redoRow?.c ?? 0,
        lastRedoAt: (redoRow?.c ?? 0) > 0 ? now : null,
        answeredAt: now
      })
      .run();
  }

  syncSessionCounts(ctx, req.sessionId);

  return {
    isCorrect,
    correctAnswer: question.correctAnswer,
    redoCount: redoRow?.c ?? 0
  };
}

/** 重算并同步会话的 answered/correct 计数（已作答口径见 ATTEMPTED_SQL） */
function syncSessionCounts(ctx: DbContext, sessionId: string): void {
  const agg = queryOne<{ answered: number; correct: number }>(
    ctx.raw,
    `SELECT COUNT(*) AS answered, COALESCE(SUM(is_correct), 0) AS correct
     FROM answer_records WHERE session_id = ? AND ${ATTEMPTED_SQL}`,
    [sessionId]
  );
  ctx.orm
    .update(practiceSessions)
    .set({
      answeredCount: agg?.answered ?? 0,
      correctCount: agg?.correct ?? 0
    })
    .where(eq(practiceSessions.id, sessionId))
    .run();
}

/** 交卷：主进程时间校正总用时 */
export function finishSession(ctx: DbContext, sessionId: string): SessionFinishRes {
  const rows = ctx.orm
    .select()
    .from(practiceSessions)
    .where(eq(practiceSessions.id, sessionId))
    .all();
  const session = rows[0];
  if (session === undefined) throw new Error(`会话不存在: ${sessionId}`);

  const now = Date.now();
  const serverElapsed = Math.max(0, Math.round((now - session.startedAt) / 1000));

  syncSessionCounts(ctx, sessionId);
  const agg = queryOne<{ answered: number; correct: number }>(
    ctx.raw,
    `SELECT COUNT(*) AS answered, COALESCE(SUM(is_correct), 0) AS correct
     FROM answer_records WHERE session_id = ? AND ${ATTEMPTED_SQL}`,
    [sessionId]
  );

  ctx.orm
    .update(practiceSessions)
    .set({
      finishedAt: now,
      totalTimeSeconds: serverElapsed,
      answeredCount: agg?.answered ?? 0,
      correctCount: agg?.correct ?? 0
    })
    .where(eq(practiceSessions.id, sessionId))
    .run();

  return {
    sessionId,
    totalQuestions: session.totalQuestions,
    answeredCount: agg?.answered ?? 0,
    correctCount: agg?.correct ?? 0,
    totalTimeSeconds: serverElapsed
  };
}

/** 获取会话（含按出题顺序排列的题目与作答记录） */
export function getSession(
  ctx: DbContext,
  id: string
): { session: PracticeSession; questions: Question[]; records: ReturnType<typeof recordRowToView>[] } | null {
  const rows = ctx.orm.select().from(practiceSessions).where(eq(practiceSessions.id, id)).all();
  const session = rows[0];
  if (session === undefined) return null;

  const ids = session.questionIds ?? [];
  const questionsById = new Map<string, Question>();
  if (ids.length > 0) {
    const qRows = ctx.orm.select().from(questions).where(inArray(questions.id, ids)).all();
    for (const row of qRows) questionsById.set(row.id, rowToQuestion(row));
  }
  const orderedQuestions: Question[] = [];
  for (const qid of ids) {
    const q = questionsById.get(qid);
    if (q !== undefined) orderedQuestions.push(q);
  }

  const recordRows = ctx.orm
    .select()
    .from(answerRecords)
    .where(eq(answerRecords.sessionId, id))
    .all();

  return {
    session: sessionRowToDomain(session),
    questions: orderedQuestions,
    records: recordRows.map(recordRowToView)
  };
}

/** 会话聚合计数（轻量）：给渲染进程答题卡刷新用，避免全量拉题目与作答记录 */
export function getSessionSummary(
  ctx: DbContext,
  id: string
): {
  sessionId: string;
  answeredCount: number;
  correctCount: number;
  totalQuestions: number;
  finishedAt: number | null;
} {
  const rows = ctx.orm
    .select()
    .from(practiceSessions)
    .where(eq(practiceSessions.id, id))
    .all();
  const session = rows[0];
  if (session === undefined) throw new Error(`会话不存在: ${id}`);
  return {
    sessionId: session.id,
    answeredCount: session.answeredCount,
    correctCount: session.correctCount,
    totalQuestions: session.totalQuestions,
    finishedAt: session.finishedAt ?? null
  };
}

export function listSessions(ctx: DbContext, page: number, pageSize: number): PageRes<PracticeSessionSummary> {
  const countRow = queryOne<{ c: number }>(
    ctx.raw,
    'SELECT COUNT(*) AS c FROM practice_sessions'
  );
  const rows = ctx.orm
    .select()
    .from(practiceSessions)
    .orderBy(sql`started_at DESC`)
    .limit(pageSize)
    .offset((page - 1) * pageSize)
    .all();
  const items: PracticeSessionSummary[] = rows.map((r) => ({
    id: r.id,
    mode: r.mode,
    title: r.title,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt ?? null,
    totalQuestions: r.totalQuestions,
    answeredCount: r.answeredCount,
    correctCount: r.correctCount,
    totalTimeSeconds: r.totalTimeSeconds
  }));
  return { items, total: countRow?.c ?? 0, page, pageSize };
}

/** 错题池：最近一次作答仍错误的题目（未掌握）；JOIN questions 保证只返回现存题 */
export function wrongQuestionPool(ctx: DbContext, limit: number): string[] {
  const rows = queryAll<{ question_id: string }>(
    ctx.raw,
    `SELECT question_id FROM (
       SELECT ar.question_id, ar.is_correct,
              ROW_NUMBER() OVER (PARTITION BY ar.question_id ORDER BY ar.answered_at DESC) AS rn
       FROM answer_records ar JOIN questions q ON q.id = ar.question_id
     ) WHERE rn = 1 AND is_correct = 0
     LIMIT ?`,
    [limit]
  );
  return rows.map((r) => r.question_id);
}

/** 组卷并直接开卷：compose 由 handler 调引擎后调用本函数 */
export function startSessionFromIds(
  ctx: DbContext,
  mode: SessionStartReq['mode'],
  title: string,
  questionIds: string[],
  paperConfig: ComposeConfig | undefined,
  durationSeconds: number | undefined
): { sessionId: string; startedAt: number } {
  return startSession(ctx, { mode, title, questionIds, paperConfig, durationSeconds });
}

/** 题目行投影（供组卷 handler 构建题目池） */
export function toComposerQuestions(rows: readonly QuestionRow[]): Array<{
  id: string;
  type: Question['type'];
  module: Question['module'];
  subModule: string;
  difficulty: number;
  source: string;
  year: number | null;
}> {
  return rows.map((r) => ({
    id: r.id,
    type: r.type,
    module: r.module,
    subModule: r.subModule,
    difficulty: r.difficulty,
    source: r.source,
    year: r.year ?? null
  }));
}
