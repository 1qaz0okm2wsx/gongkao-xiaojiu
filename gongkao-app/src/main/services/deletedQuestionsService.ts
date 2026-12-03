/**
 * services/deletedQuestionsService.ts — 已删除题目的软墓碑。
 *
 * 内容包/源题库重新导入时，如果用户明确删除过某道题，不能因为题库中已不存在
 * 就把它悄悄带回来。墓碑保存在 app_kv（随 user-data/settings.json 导出），
 * 只记录稳定身份：externalId 优先，否则 fingerprint。
 */
import type { DbContext } from '@main/db/client';

export const DELETED_QUESTIONS_KEY = 'questions.deleted';

export function readDeletedQuestionKeys(ctx: DbContext): Set<string> {
  const row = ctx.raw
    .prepare('SELECT value FROM app_kv WHERE key = ?')
    .get(DELETED_QUESTIONS_KEY) as { value: string } | undefined;
  if (row === undefined) return new Set();
  try {
    const parsed: unknown = JSON.parse(row.value);
    return new Set(
      Array.isArray(parsed) ? parsed.filter((key): key is string => typeof key === 'string') : []
    );
  } catch {
    return new Set();
  }
}

export function deletedQuestionKey(
  externalId: string | null | undefined,
  fingerprint: string
): string {
  const ext = externalId?.trim() ?? '';
  return ext !== '' ? `ext:${ext}` : `fp:${fingerprint}`;
}

export function isDeletedQuestion(
  deleted: ReadonlySet<string>,
  externalId: string | null | undefined,
  fingerprint: string
): boolean {
  return deleted.has(deletedQuestionKey(externalId, fingerprint));
}

/** 删除题目时写入墓碑；同一事务内调用，和题目删除一起提交或回滚。 */
export function rememberDeletedQuestions(
  ctx: DbContext,
  rows: ReadonlyArray<{ externalId: string | null; fingerprint: string }>
): void {
  if (rows.length === 0) return;
  const deleted = readDeletedQuestionKeys(ctx);
  for (const row of rows) {
    deleted.add(deletedQuestionKey(row.externalId, row.fingerprint));
  }
  ctx.raw
    .prepare(
      `INSERT INTO app_kv (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
    .run(DELETED_QUESTIONS_KEY, JSON.stringify([...deleted]), Date.now());
}
