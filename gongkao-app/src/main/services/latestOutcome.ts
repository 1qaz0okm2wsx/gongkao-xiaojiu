/**
 * services/latestOutcome.ts — `question_latest_outcome` 物化表的唯一维护入口。
 *
 * 背景：analytics / session / drill / question 多处需要「每题最近一次作答」，原先各写一遍
 * `ROW_NUMBER() OVER (PARTITION BY question_id ORDER BY answered_at DESC, id DESC)`。
 * 在 5 万+ 作答量下这是 `SCAN ... USING INDEX`（按索引顺序全扫），随数据增长线性劣化。
 * 改为物化表后这类查询变成主键/索引查找（O(log n)）。
 *
 * 一致性要求：所有写 answer_records 的路径必须同步调用 refreshLatestOutcome，
 * 且与记录写入处于同一事务。当前调用点：sessionService.saveAnswer。
 * 删题时由外键级联删除 answer_records，需显式清理本表（无外键）。
 */

import { eq, inArray } from 'drizzle-orm';
import type { DbContext } from '@main/db/client';
import { questionLatestFlags, questionLatestOutcome } from '@main/db/schema';
import { ATTEMPTED_SQL, queryOne } from '@main/db/sql';

/**
 * 重算单题的最近一次**已作答**记录并 upsert 到物化表；该题从未作答时删除行。
 *
 * 口径严格对齐 ATTEMPTED_SQL（仅浏览未作答的记录不算已作答）：
 * 「仅浏览」记录 is_correct 为 NULL 且答案为空，它们既不进错题池也不进模块正确率，
 * 若让它们参与「最近一次」判定，会把一道真错题在用户重看之后变成「已订正」，污染错题本。
 */
export function refreshLatestOutcome(ctx: DbContext, questionId: string): void {
  const row = queryOne<{
    is_correct: number | null;
    answered_at: number;
    cnt: number;
  }>(
    ctx.raw,
    `SELECT is_correct, answered_at,
            (SELECT COUNT(*) FROM answer_records
             WHERE question_id = ? AND ${ATTEMPTED_SQL}) AS cnt
     FROM answer_records WHERE question_id = ? AND ${ATTEMPTED_SQL}
     ORDER BY answered_at DESC, id DESC
     LIMIT 1`,
    [questionId, questionId]
  );

  if (row === undefined) {
    ctx.orm.delete(questionLatestOutcome).where(eq(questionLatestOutcome.questionId, questionId)).run();
    return;
  }

  // 又答错了：之前的「保留/移出」逐题覆盖失效，重新按最新作答进入错题本。
  if (row.is_correct === 0) {
    ctx.raw.prepare('DELETE FROM wrong_book_overrides WHERE question_id = ?').run(questionId);
  }

  ctx.orm
    .insert(questionLatestOutcome)
    .values({
      questionId,
      isCorrect: row.is_correct === null ? null : row.is_correct === 1,
      answeredAt: row.answered_at,
      answeredCount: row.cnt
    })
    .onConflictDoUpdate({
      target: questionLatestOutcome.questionId,
      set: {
        isCorrect: row.is_correct === null ? null : row.is_correct === 1,
        answeredAt: row.answered_at,
        answeredCount: row.cnt
      }
    })
    .run();
}

/** 批量清理物化行（删题时调用，与题目删除同事务） */
export function dropLatestOutcomes(ctx: DbContext, questionIds: readonly string[]): void {
  if (questionIds.length === 0) return;
  ctx.orm.delete(questionLatestOutcome).where(inArray(questionLatestOutcome.questionId, [...questionIds])).run();
  ctx.orm.delete(questionLatestFlags).where(inArray(questionLatestFlags.questionId, [...questionIds])).run();
}

/** 收藏/存疑是每题全局状态；显式切换时写入，普通浏览落盘不得覆盖。 */
export function setLatestFlag(
  ctx: DbContext,
  questionId: string,
  kind: 'favorite' | 'uncertain',
  value: boolean
): void {
  const now = Date.now();
  const current = ctx.orm.select().from(questionLatestFlags).where(eq(questionLatestFlags.questionId, questionId)).all()[0];
  const next = {
    questionId,
    markedFavorite: current?.markedFavorite ?? false,
    markedUncertain: current?.markedUncertain ?? false,
    favoriteAt: current?.favoriteAt ?? null,
    uncertainAt: current?.uncertainAt ?? null,
    updatedAt: now
  };
  if (kind === 'favorite') {
    next.markedFavorite = value;
    // 已收藏的题被切题/提交再次经过这里时不能刷新 favoriteAt：
    // 收藏时间筛选依赖它表示「用户最后一次显式收藏」。
    if (!value) next.favoriteAt = null;
    else if (current === undefined || current.markedFavorite !== true || next.favoriteAt === null) {
      next.favoriteAt = now;
    }
  } else {
    next.markedUncertain = value;
    if (!value) next.uncertainAt = null;
    else if (current === undefined || current.markedUncertain !== true || next.uncertainAt === null) {
      next.uncertainAt = now;
    }
  }
  ctx.orm
    .insert(questionLatestFlags)
    .values(next)
    .onConflictDoUpdate({
      target: questionLatestFlags.questionId,
      set: {
        markedFavorite: next.markedFavorite,
        markedUncertain: next.markedUncertain,
        favoriteAt: next.favoriteAt,
        uncertainAt: next.uncertainAt,
        updatedAt: next.updatedAt
      }
    })
    .run();
}

/** 全量重建（迁移/修复用；正常路径不需要） */
export function rebuildLatestOutcomes(ctx: DbContext): number {
  ctx.raw.exec('DELETE FROM question_latest_outcome');
  ctx.raw.exec(`
    INSERT INTO question_latest_outcome (question_id, is_correct, answered_at, answered_count)
    SELECT question_id, is_correct, answered_at, cnt FROM (
      SELECT ar.question_id AS question_id,
             ar.is_correct AS is_correct,
             ar.answered_at AS answered_at,
             ROW_NUMBER() OVER (PARTITION BY ar.question_id ORDER BY ar.answered_at DESC, ar.id DESC) AS rn,
             COUNT(*) OVER (PARTITION BY ar.question_id) AS cnt
      FROM answer_records ar
      WHERE ar.question_id IN (SELECT id FROM questions)
        AND ar.graded_at IS NOT NULL
    )
    WHERE rn = 1
  `);
  const row = queryOne<{ c: number }>(ctx.raw, 'SELECT COUNT(*) AS c FROM question_latest_outcome');
  return row?.c ?? 0;
}
