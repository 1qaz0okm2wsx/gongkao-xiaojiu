/**
 * services/wrongBookService.ts — 错题本逐题覆盖状态。
 *
 * 默认口径：错题本按「最近一次作答仍错」收录，答对后自动移出。
 * 但错题训练里答对后用户可能选择「保留」，或者全局关闭自动移出；
 * 逐题覆盖表让这两个选择只影响当前题，而不是全局开关。
 */
import type { DbContext } from '@main/db/client';

export type WrongBookOverrideState = 'kept' | 'removed';

export function setWrongBookOverride(
  ctx: DbContext,
  questionId: string,
  state: WrongBookOverrideState | null
): void {
  if (state === null) {
    ctx.raw.prepare('DELETE FROM wrong_book_overrides WHERE question_id = ?').run(questionId);
    return;
  }
  ctx.raw
    .prepare(
      `INSERT INTO wrong_book_overrides (question_id, state, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(question_id) DO UPDATE SET
         state = excluded.state,
         updated_at = excluded.updated_at`
    )
    .run(questionId, state, Date.now());
}

export function clearWrongBookOverride(ctx: DbContext, questionId: string): void {
  ctx.raw.prepare('DELETE FROM wrong_book_overrides WHERE question_id = ?').run(questionId);
}