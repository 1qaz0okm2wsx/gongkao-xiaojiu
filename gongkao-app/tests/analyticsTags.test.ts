/**
 * tests/analyticsTags.test.ts — F19-9：标签热力（按题目标签聚合作答数 / 正确率，真实 SQLite）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => process.cwd(), getPath: () => '' },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() }
}));

import { closeDb, getDb, type DbContext } from '@main/db/client';
import { tagHeatmap } from '@main/services/analytics';
import { analyticsHandlers } from '@main/ipc/handlers/analyticsHandlers';

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-tag-heat-'));
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'test.db');
});

afterEach(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  rmSync(tmpDir, { recursive: true, force: true });
});

function insertQuestion(ctx: DbContext, id: string): void {
  const now = Date.now();
  ctx.raw
    .prepare(
      `INSERT INTO questions (id, type, stem, correct_answer, explanation, module, sub_module,
        difficulty, source, region, fingerprint, created_at, updated_at)
       VALUES (?, 'single_choice', '题干', '"A"', '', 'verbal', '中心理解', 3, '', '', ?, ?, ?)`
    )
    .run(id, `fp-${id}`, now, now);
}

function insertAnswer(
  ctx: DbContext,
  id: string,
  questionId: string,
  correct: 0 | 1,
  answeredAt: number
): void {
  ctx.raw
    .prepare(
      `INSERT INTO answer_records (id, session_id, question_id, user_answer, is_correct, answered_at)
       VALUES (?, 's-1', ?, '"A"', ?, ?)`
    )
    .run(id, questionId, correct, answeredAt);
}

describe('F19-9 标签热力', () => {
  it('按题目标签聚合作答数与正确率，未作答标签返回 answered=0', () => {
    const ctx = getDb();
    const now = Date.now();
    ctx.raw
      .prepare(
        `INSERT INTO practice_sessions (id, mode, title, question_ids, started_at, total_questions)
         VALUES ('s-1', 'random', '测试', '[]', ?, 0)`
      )
      .run(now);
    insertQuestion(ctx, 'q-1');
    insertQuestion(ctx, 'q-2');
    insertQuestion(ctx, 'q-3');
    ctx.raw.prepare(`INSERT INTO tags (id, name, category) VALUES ('t-1', '高频考点', 'custom')`).run();
    ctx.raw.prepare(`INSERT INTO tags (id, name, category) VALUES ('t-2', '易错', 'custom')`).run();
    ctx.raw.prepare(`INSERT INTO tags (id, name, category) VALUES ('t-3', '未练标签', 'custom')`).run();
    ctx.raw.prepare(`INSERT INTO question_tags (question_id, tag_id) VALUES ('q-1', 't-1')`).run();
    ctx.raw.prepare(`INSERT INTO question_tags (question_id, tag_id) VALUES ('q-2', 't-1')`).run();
    ctx.raw.prepare(`INSERT INTO question_tags (question_id, tag_id) VALUES ('q-2', 't-2')`).run();
    ctx.raw.prepare(`INSERT INTO question_tags (question_id, tag_id) VALUES ('q-3', 't-3')`).run();
    // 标签「高频考点」：q-1 对、q-2 错 → 2 次作答 50%；「易错」：q-2 错 → 1 次 0%；「未练标签」：0 次
    insertAnswer(ctx, 'a-1', 'q-1', 1, now - 1000);
    insertAnswer(ctx, 'a-2', 'q-2', 0, now - 2000);

    const rows = tagHeatmap(ctx, undefined);
    const byTag = new Map(rows.map((r) => [r.tag, r]));
    expect(byTag.get('高频考点')).toEqual({ tag: '高频考点', answered: 2, correct: 1, accuracy: 0.5 });
    expect(byTag.get('易错')).toEqual({ tag: '易错', answered: 1, correct: 0, accuracy: 0 });
    expect(byTag.get('未练标签')).toEqual({ tag: '未练标签', answered: 0, correct: 0, accuracy: 0 });
    // 按作答数降序：高频考点在易错之前
    expect(rows.findIndex((r) => r.tag === '高频考点')).toBeLessThan(
      rows.findIndex((r) => r.tag === '易错')
    );
  });

  it('days 时间窗口过滤历史作答', () => {
    const ctx = getDb();
    const now = Date.now();
    ctx.raw
      .prepare(
        `INSERT INTO practice_sessions (id, mode, title, question_ids, started_at, total_questions)
         VALUES ('s-1', 'random', '测试', '[]', ?, 0)`
      )
      .run(now);
    insertQuestion(ctx, 'q-1');
    ctx.raw.prepare(`INSERT INTO tags (id, name, category) VALUES ('t-1', '窗口标签', 'custom')`).run();
    ctx.raw.prepare(`INSERT INTO question_tags (question_id, tag_id) VALUES ('q-1', 't-1')`).run();
    insertAnswer(ctx, 'a-old', 'q-1', 0, now - 40 * 24 * 60 * 60 * 1000);
    // 同一 session+question 唯一：第二次作答换一个 session
    ctx.raw
      .prepare(
        `INSERT INTO practice_sessions (id, mode, title, question_ids, started_at, total_questions)
         VALUES ('s-2', 'random', '测试2', '[]', ?, 0)`
      )
      .run(now);
    ctx.raw
      .prepare(
        `INSERT INTO answer_records (id, session_id, question_id, user_answer, is_correct, answered_at)
         VALUES ('a-new', 's-2', 'q-1', '"A"', 1, ?)`
      )
      .run(now - 1000);

    const all = tagHeatmap(ctx, undefined).find((r) => r.tag === '窗口标签');
    expect(all?.answered).toBe(2);
    expect(all?.accuracy).toBe(0.5);
    const week = tagHeatmap(ctx, 7).find((r) => r.tag === '窗口标签');
    expect(week?.answered).toBe(1);
    expect(week?.accuracy).toBe(1);
  });

  it('analytics:subModuleHeatmap handler 同时返回 rows 与 tagRows', async () => {
    const ctx = getDb();
    insertQuestion(ctx, 'q-1');
    ctx.raw.prepare(`INSERT INTO tags (id, name, category) VALUES ('t-1', 'Handler 标签', 'custom')`).run();
    ctx.raw.prepare(`INSERT INTO question_tags (question_id, tag_id) VALUES ('q-1', 't-1')`).run();
    const handler = analyticsHandlers['analytics:subModuleHeatmap'];
    if (handler === undefined) throw new Error('handler missing');
    const res = await handler({ days: 7 }, {} as never);
    expect(Array.isArray(res.rows)).toBe(true);
    expect(res.tagRows.some((r) => r.tag === 'Handler 标签')).toBe(true);
  });
});
