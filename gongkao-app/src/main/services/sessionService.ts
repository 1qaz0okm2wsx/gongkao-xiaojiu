/**
 * services/sessionService.ts — 练习会话与逐题作答（提示词 4）。
 *
 * - 作答按题增量写入 answer_records（崩溃不丢数据），同一会话同一题 upsert。
 * - is_correct 由主进程判分（不信任渲染进程）。
 * - 交卷时总用时以主进程时间校正（防止前端篡改）。
 */
import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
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
  type PracticeSessionRow
} from '@main/db/schema';
import { gradeAnswer } from './grade';
import { captureSessionEndSnapshot } from './goalService';
import { refreshLatestOutcome, setLatestFlag } from './latestOutcome';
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
    durationSeconds: row.durationSeconds ?? null,
    studyMode: row.studyMode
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
  // 入参可能来自旧客户端 / 集合开练：先去重，避免「请求 5、命中 4」被误判成题目缺失。
  const questionIds = [...new Set(req.questionIds)];
  if (questionIds.length === 0) throw new Error('练习至少需要一道题目');
  const found = ctx.orm
    .select({ id: questions.id })
    .from(questions)
    .where(inArray(questions.id, questionIds))
    .all();
  if (found.length !== questionIds.length) {
    throw new Error(`部分题目不存在（请求 ${questionIds.length}，命中 ${found.length}）`);
  }

  const now = Date.now();
  // 不再静默把 1 分钟改成 2 分钟：界面显示与实际倒计时必须一致，非法输入明确报错。
  if (req.durationSeconds !== undefined && req.durationSeconds < MIN_COUNTDOWN_SECONDS) {
    throw new Error(`倒计时最少 ${Math.floor(MIN_COUNTDOWN_SECONDS / 60)} 分钟`);
  }
  const duration = req.durationSeconds !== undefined ? req.durationSeconds : null;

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
      questionIds,
      startedAt: now,
      totalQuestions: questionIds.length,
      durationSeconds: duration,
      studyMode: req.studyMode === true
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

  // 背题模式硬防线：即使渲染层误调 saveAnswer，也绝不写入作答记录（不污染错题本 / 正确率 / 趋势）。
  // 必须放在「已交卷」检查之前：背题会话交卷后仍可能触发自动保存，直接返回空结果即可。
  if (session.studyMode) {
    return { isCorrect: null, correctAnswer: question.correctAnswer, redoCount: 0 };
  }

  // 交卷后的迟到请求（自动保存、切题落盘、旧窗口重试）绝不能改写会话计数与统计快照。
  if (session.finishedAt !== null) {
    throw new Error('本次练习已交卷，不能再修改作答');
  }
  // 只允许写入本会话包含的题目：否则可给任意题制造一条「属于该会话」的隐藏作答记录，
  // 污染正确率/错题本，且该记录永远不会出现在会话题目列表里。
  if (!Array.isArray(session.questionIds) || !session.questionIds.includes(req.questionId)) {
    throw new Error('题目不属于本次练习会话');
  }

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

  // 兼容直接调用服务层的旧路径 / 测试：普通保存若带 true，也同步到全局收藏/存疑表；
  // 渲染层的浏览保存带 false 且无 Changed 标记，不会覆盖全局状态。
  const favoriteChanged = req.favoriteChanged === true || (req.favoriteChanged === undefined && req.markedFavorite);
  const uncertainChanged = req.uncertainChanged === true || (req.uncertainChanged === undefined && req.markedUncertain);
  const result = ctx.raw.transaction(() => {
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
        .set(
          attempted
            ? {
                userAnswer: userAnswerForDb,
                isCorrect,
                timeSpentSeconds: req.timeSpentSeconds,
                errorReasonTag:
                  req.errorReasonTag === undefined ? existing[0].errorReasonTag : req.errorReasonTag,
                markedUncertain: req.markedUncertain,
                markedFavorite: req.markedFavorite,
                redoCount: redoRow?.c ?? 0,
                lastRedoAt: (redoRow?.c ?? 0) > 0 ? now : null,
                answeredAt: now
              }
            : {
                // 仅浏览/切换标记：保留已提交答案、判分与原有作答时间，只更新时间与标记。
                timeSpentSeconds: Math.max(existing[0].timeSpentSeconds, req.timeSpentSeconds),
                errorReasonTag:
                  req.errorReasonTag === undefined ? existing[0].errorReasonTag : req.errorReasonTag,
                markedUncertain: req.markedUncertain,
                markedFavorite: req.markedFavorite
              }
        )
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

    if (favoriteChanged) {
      setLatestFlag(ctx, req.questionId, 'favorite', req.markedFavorite);
    }
    if (uncertainChanged) {
      setLatestFlag(ctx, req.questionId, 'uncertain', req.markedUncertain);
    }
    syncSessionCounts(ctx, req.sessionId);
    // 记录、会话计数、每题最近作答、每题收藏/存疑状态全部在同一事务内提交或回滚。
    refreshLatestOutcome(ctx, req.questionId);
    return {
      isCorrect,
      correctAnswer: question.correctAnswer,
      redoCount: redoRow?.c ?? 0
    };
  })();
  return result;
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

interface SessionAnswerCounts {
  answered: number;
  correct: number;
  /** 有客观判分的作答数（主观题 is_correct 为 NULL，不计入得分分母） */
  judged: number;
}

function countSessionAnswers(ctx: DbContext, sessionId: string): SessionAnswerCounts {
  const agg = queryOne<{ answered: number; correct: number; judged: number }>(
    ctx.raw,
    `SELECT COUNT(*) AS answered,
            COALESCE(SUM(is_correct), 0) AS correct,
            COALESCE(SUM(CASE WHEN is_correct IS NOT NULL THEN 1 ELSE 0 END), 0) AS judged
     FROM answer_records WHERE session_id = ? AND ${ATTEMPTED_SQL}`,
    [sessionId]
  );
  return {
    answered: agg?.answered ?? 0,
    correct: agg?.correct ?? 0,
    judged: agg?.judged ?? 0
  };
}

/** 交卷：主进程时间校正总用时；同时写入一行统计快照（预测分趋势图数据源） */
export function finishSession(
  ctx: DbContext,
  sessionId: string,
  pausedTotalMs = 0
): SessionFinishRes {
  const rows = ctx.orm
    .select()
    .from(practiceSessions)
    .where(eq(practiceSessions.id, sessionId))
    .all();
  const session = rows[0];
  if (session === undefined) throw new Error(`会话不存在: ${sessionId}`);

  // 幂等：重复交卷（渲染层重试 / 二次调用）直接返回已落库的计数，不再写第二条快照。
  if (session.finishedAt !== null) {
    const counts = countSessionAnswers(ctx, sessionId);
    // 旧版本可能在「快照失败被吞掉」后留下已交卷但无快照的会话；这里补写一次。
    if (!session.studyMode && counts.judged > 0) {
      backfillSnapshotIfMissing(ctx, sessionId, counts);
    }
    return {
      sessionId,
      totalQuestions: session.totalQuestions,
      answeredCount: session.answeredCount,
      correctCount: session.correctCount,
      judgedCount: counts.judged,
      totalTimeSeconds: session.totalTimeSeconds
    };
  }

  const now = Date.now();
  const wallElapsedMs = Math.max(0, now - session.startedAt);
  // 暂停期间计时停走：总用时扣除渲染层累计的暂停时长（不能超过墙钟总时长）。
  const pausedMs = Math.max(0, Math.min(wallElapsedMs, Math.round(pausedTotalMs)));
  const serverElapsed = Math.max(0, Math.round((wallElapsedMs - pausedMs) / 1000));
  // 背题模式不计时：浏览墙钟时间不写入 total_time_seconds（历史页显示「—」）
  const effectiveElapsed = session.studyMode ? 0 : serverElapsed;

  // 会话终态、计数与统计快照必须同一事务：旧实现先提交 finished_at 再单独写快照并吞异常，
  // 快照失败后重复交卷直接返回，预测分趋势会永久缺一个点。
  ctx.raw.transaction(() => {
    const counts = countSessionAnswers(ctx, sessionId);
    ctx.orm
      .update(practiceSessions)
      .set({
        finishedAt: now,
        totalTimeSeconds: effectiveElapsed,
        answeredCount: counts.answered,
        correctCount: counts.correct
      })
      .where(eq(practiceSessions.id, sessionId))
      .run();
    // - 背题模式不产生作答数据，写入快照会把 0 分混入预测分趋势，必须跳过；
    // - 一题未答 / 纯主观（申论）场次没有客观判分，也不能写 0 分快照。
    if (!session.studyMode && counts.judged > 0) {
      const sessionScore = Math.round((counts.correct / counts.judged) * 100);
      captureSessionEndSnapshot(ctx, sessionId, sessionScore);
    }
  })();

  const finalCounts = countSessionAnswers(ctx, sessionId);
  return {
    sessionId,
    totalQuestions: session.totalQuestions,
    answeredCount: finalCounts.answered,
    correctCount: finalCounts.correct,
    judgedCount: finalCounts.judged,
    totalTimeSeconds: effectiveElapsed
  };
}

/** 已交卷但缺少统计快照时补写（历史数据修复）。 */
function backfillSnapshotIfMissing(
  ctx: DbContext,
  sessionId: string,
  counts: SessionAnswerCounts
): void {
  const existing = queryOne<{ c: number }>(
    ctx.raw,
    'SELECT COUNT(*) AS c FROM stats_snapshots WHERE session_id = ?',
    [sessionId]
  );
  if ((existing?.c ?? 0) > 0) return;
  const sessionScore = Math.round((counts.correct / counts.judged) * 100);
  captureSessionEndSnapshot(ctx, sessionId, sessionScore);
}

/** 获取会话（含按出题顺序排列的题目与作答记录） */
export function getSession(
  ctx: DbContext,
  id: string
): {
  session: PracticeSession;
  questions: Question[];
  records: ReturnType<typeof recordRowToView>[];
  flags: Record<string, { favorite: boolean; uncertain: boolean }>;
} | null {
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

  const flagRows = ids.length > 0
    ? queryAll<{ question_id: string; marked_favorite: number; marked_uncertain: number }>(
        ctx.raw,
        `SELECT question_id, marked_favorite, marked_uncertain FROM question_latest_flags
         WHERE question_id IN (${ids.map(() => '?').join(',')})`,
        ids
      )
    : [];
  const flags: Record<string, { favorite: boolean; uncertain: boolean }> = {};
  for (const row of flagRows) {
    flags[row.question_id] = {
      favorite: row.marked_favorite === 1,
      uncertain: row.marked_uncertain === 1
    };
  }
  return {
    session: sessionRowToDomain(session),
    questions: orderedQuestions,
    records: recordRows.map(recordRowToView),
    flags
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
  judgedCount: number;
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
  const counts = countSessionAnswers(ctx, id);
  return {
    sessionId: session.id,
    answeredCount: session.answeredCount,
    correctCount: session.correctCount,
    judgedCount: counts.judged,
    totalQuestions: session.totalQuestions,
    finishedAt: session.finishedAt ?? null
  };
}

export function listSessions(
  ctx: DbContext,
  page: number,
  pageSize: number,
  filter?: {
    kind?: 'all' | 'practice' | 'paper' | 'drill' | 'study' | undefined;
    sinceMs?: number | undefined;
    untilMs?: number | undefined;
  }
): PageRes<PracticeSessionSummary> {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  const kind = filter?.kind ?? 'all';
  // 口径：练习 = 非试卷、非背题（含顺序/随机/自适应/专题）；试卷 = mode='paper'；背题 = study_mode=1
  if (kind === 'study') {
    clauses.push('study_mode = 1');
  } else if (kind === 'paper') {
    clauses.push("mode = 'paper'", 'study_mode = 0');
  } else if (kind === 'drill') {
    clauses.push("mode = 'special_drill'", 'study_mode = 0');
  } else if (kind === 'practice') {
    clauses.push("mode NOT IN ('paper', 'special_drill')", 'study_mode = 0');
  }
  if (filter?.sinceMs !== undefined) {
    clauses.push('started_at >= ?');
    params.push(filter.sinceMs);
  }
  if (filter?.untilMs !== undefined) {
    clauses.push('started_at <= ?');
    params.push(filter.untilMs);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

  const countRow = queryOne<{ c: number }>(
    ctx.raw,
    `SELECT COUNT(*) AS c FROM practice_sessions ${where}`,
    params
  );
  const rows = queryAll<{
    id: string;
    mode: PracticeSessionSummary['mode'];
    title: string;
    started_at: number;
    finished_at: number | null;
    total_questions: number;
    answered_count: number;
    correct_count: number;
    judged_count: number;
    total_time_seconds: number;
    study_mode: number;
  }>(
    ctx.raw,
    `SELECT id, mode, title, started_at, finished_at, total_questions, answered_count,
            correct_count, total_time_seconds, study_mode,
            (SELECT COUNT(*) FROM answer_records ar
              WHERE ar.session_id = practice_sessions.id AND ar.is_correct IS NOT NULL) AS judged_count
     FROM practice_sessions ${where}
     ORDER BY started_at DESC
     LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize]
  );
  const items: PracticeSessionSummary[] = rows.map((r) => ({
    id: r.id,
    mode: r.mode,
    title: r.title,
    startedAt: r.started_at,
    finishedAt: r.finished_at ?? null,
    totalQuestions: r.total_questions,
    answeredCount: r.answered_count,
    correctCount: r.correct_count,
    judgedCount: r.judged_count,
    totalTimeSeconds: r.total_time_seconds,
    studyMode: r.study_mode === 1
  }));
  return { items, total: countRow?.c ?? 0, page, pageSize };
}

/**
 * 批量删除练习场次（不删题目）。
 *
 * 删除会话会级联删除该会话的 answer_records（外键 ON DELETE CASCADE）。而这些记录可能正是
 * 某些题目「最近一次作答」的来源，删除后必须重算物化表，否则错题本 / 收藏 / 模块正确率会保留
 * 已被删除会话的旧状态。stats_snapshots 无外键，也要同步清理——否则预测分趋势里会留下
 * 指向已删除会话的快照点。
 */
export function deleteSessions(ctx: DbContext, ids: readonly string[]): { deleted: number } {
  const unique = [...new Set(ids.filter((id) => id.length > 0))];
  if (unique.length === 0) return { deleted: 0 };
  const placeholders = unique.map(() => '?').join(',');

  const affected = queryAll<{ question_id: string }>(
    ctx.raw,
    `SELECT DISTINCT question_id FROM answer_records WHERE session_id IN (${placeholders})`,
    unique
  );

  let deleted = 0;
  const run = ctx.raw.transaction(() => {
    deleted = ctx.raw
      .prepare(`DELETE FROM practice_sessions WHERE id IN (${placeholders})`)
      .run(...unique).changes;
    ctx.raw
      .prepare(`DELETE FROM stats_snapshots WHERE session_id IN (${placeholders})`)
      .run(...unique);
    // 草稿纸按 draft:{sessionId} 存在 app_kv（软引用，无外键），删会话必须一并清理
    const draftKeys = unique.map((id) => `draft:${id}`);
    ctx.raw
      .prepare(`DELETE FROM app_kv WHERE key IN (${draftKeys.map(() => '?').join(',')})`)
      .run(...draftKeys);
    // 受影响题目的剩余记录：重算二刷次数与最近二刷时间。
    // redo_count / last_redo_at 是冗余字段（口径见 ATTEMPTED_SQL），删会话会让它们指向已删除的
    // 作答记录；此处按「除本记录所在会话外的实际作答会话数」重算，仅浏览记录不计入。
    // 级联删除已移除目标会话的记录，故只更新 affected 题的剩余记录。
    if (affected.length > 0) {
      const questionIds = affected.map((row) => row.question_id);
      const qPlaceholders = questionIds.map(() => '?').join(',');
      ctx.raw
        .prepare(
          `UPDATE answer_records SET
             redo_count = (SELECT COUNT(DISTINCT ar2.session_id) FROM answer_records ar2
                           WHERE ar2.question_id = answer_records.question_id
                             AND ar2.session_id != answer_records.session_id
                             AND ${ATTEMPTED_SQL}),
             last_redo_at = (SELECT MAX(ar2.answered_at) FROM answer_records ar2
                             WHERE ar2.question_id = answer_records.question_id
                               AND ar2.session_id != answer_records.session_id
                               AND ${ATTEMPTED_SQL})
           WHERE question_id IN (${qPlaceholders})`
        )
        .run(...questionIds);
    }
    // 收藏/存疑是每题全局状态，不随练习场次删除而撤销；这里只重算「最近一次作答」，
    // 避免把用户在其他会话点过的星标/存疑标记一起清掉。删题时才由 dropLatestOutcomes 清理。
    for (const row of affected) refreshLatestOutcome(ctx, row.question_id);
  });
  run();
  return { deleted };
}

/**
 * 错题池：最近一次「已作答」仍错误的题目（未掌握）。
 * 走 question_latest_outcome 物化表（PK/索引查找）——物化表已按 ATTEMPTED_SQL 口径预筛，
 * 「仅浏览未作答」的记录不会顶掉真错题状态（旧实现直接对 answer_records 取 ROW_NUMBER，
 * 用户重看一遍错题就会把它从错题池里挤掉）。JOIN questions 保证只返回现存题。
 */
export function wrongQuestionPool(ctx: DbContext, limit: number): string[] {
  const rows = queryAll<{ question_id: string }>(
    ctx.raw,
    `SELECT qlo.question_id AS question_id FROM question_latest_outcome qlo
     JOIN questions q ON q.id = qlo.question_id
     WHERE qlo.is_correct = 0
     ORDER BY qlo.answered_at DESC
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
  durationSeconds: number | undefined,
  studyMode = false
): { sessionId: string; startedAt: number } {
  return startSession(ctx, { mode, title, questionIds, paperConfig, durationSeconds, studyMode });
}

/** 组卷题目池的列投影（只取组卷需要的字段，绝不把含 base64 图片的题干/材料整行读进内存） */
export interface ComposerQuestionRow {
  id: string;
  type: Question['type'];
  module: Question['module'];
  subModule: string;
  difficulty: number;
  source: string;
  year: number | null;
  hasImages: boolean;
  region: string;
}

/** 题目行投影（供组卷 handler 构建题目池） */
export function toComposerQuestions(rows: readonly ComposerQuestionRow[]): Array<{
  id: string;
  type: Question['type'];
  module: Question['module'];
  subModule: string;
  difficulty: number;
  source: string;
  year: number | null;
  hasImages: boolean;
  region: string;
}> {
  return rows.map((r) => ({
    id: r.id,
    type: r.type,
    module: r.module,
    subModule: r.subModule,
    difficulty: r.difficulty,
    source: r.source,
    year: r.year ?? null,
    hasImages: r.hasImages,
    region: r.region
  }));
}
