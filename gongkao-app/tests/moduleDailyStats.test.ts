/**
 * tests/moduleDailyStats.test.ts — Q-4 模块日粒度汇总表（触发器维护 + 迁移回填 + 与原始 SQL 等价）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));

import { closeDb, getDb } from '@main/db/client';
import { moduleSummary } from '@main/services/analytics';
import type { ModuleSummary } from '@shared/types';

let tmpDir: string;
let dbPath: string;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-mds-'));
  dbPath = path.join(tmpDir, 'test.db');
  process.env['GONGKAO_DB_PATH'] = dbPath;
});

afterEach(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  rmSync(tmpDir, { recursive: true, force: true });
});

function seedQuestions(raw: ReturnType<typeof getDb>['raw']): void {
  const stmt = raw.prepare(
    `INSERT INTO questions (id, type, stem, correct_answer, module, difficulty, fingerprint, created_at, updated_at)
     VALUES (?, 'single_choice', '题干', '["A"]', ?, 3, ?, 1, 1)`
  );
  stmt.run('q1', 'verbal', 'f1');
  stmt.run('q2', 'verbal', 'f2');
  stmt.run('q3', 'quantitative', 'f3');
  stmt.run('q4', 'verbal', 'f4');
  stmt.run('q5', 'verbal', 'f5');
  stmt.run('q6', 'data_analysis', 'f6');
  const s = raw.prepare(
    `INSERT INTO practice_sessions (id, mode, title, question_ids, started_at) VALUES (?, 'sequential', '', ?, ?)`
  );
  for (let i = 1; i <= 8; i += 1) s.run(`s${i}`, '[]', 1);
}

function insertRecord(
  raw: ReturnType<typeof getDb>['raw'],
  id: string,
  sessionId: string,
  questionId: string,
  isCorrect: number | null,
  timeSeconds: number,
  answeredAt: number
): void {
  raw
    .prepare(
      `INSERT INTO answer_records
         (id, session_id, question_id, user_answer, is_correct, time_spent_seconds, answered_at)
       VALUES (?, ?, ?, NULL, ?, ?, ?)`
    )
    .run(id, sessionId, questionId, isCorrect, timeSeconds, answeredAt);
}

/** 旧实现口径（直接扫 answer_records）作为等价基准 */
function baseline(raw: ReturnType<typeof getDb>['raw'], cutoff: number): Map<
  string,
  {
    answered: number;
    correct: number;
    avgTime: number;
    timeStd: number;
    trend: Array<{ date: string; accuracy: number }>;
  }
> {
  const agg = raw
    .prepare(
      `SELECT q.module AS module,
              COUNT(*) AS answered,
              SUM(ar.is_correct) AS correct,
              AVG(ar.time_spent_seconds) AS avg_time,
              SQRT(MAX(0, AVG(ar.time_spent_seconds * ar.time_spent_seconds)
                          - AVG(ar.time_spent_seconds) * AVG(ar.time_spent_seconds))) AS time_std
       FROM answer_records ar JOIN questions q ON q.id = ar.question_id
       WHERE ar.answered_at >= ? AND ar.is_correct IS NOT NULL
       GROUP BY q.module`
    )
    .all(cutoff) as Array<{
    module: string;
    answered: number;
    correct: number | null;
    avg_time: number | null;
    time_std: number | null;
  }>;
  const trends = raw
    .prepare(
      `SELECT q.module AS module,
              date(ar.answered_at / 1000, 'unixepoch', 'localtime', 'weekday 0', '-6 days') AS week,
              COUNT(*) AS answered, SUM(ar.is_correct) AS correct
       FROM answer_records ar JOIN questions q ON q.id = ar.question_id
       WHERE ar.answered_at >= ? AND ar.is_correct IS NOT NULL
       GROUP BY module, week ORDER BY week ASC`
    )
    .all(cutoff) as Array<{ module: string; week: string; answered: number; correct: number }>;
  const out = new Map<
    string,
    {
      answered: number;
      correct: number;
      avgTime: number;
      timeStd: number;
      trend: Array<{ date: string; accuracy: number }>;
    }
  >();
  for (const row of agg) {
    out.set(row.module, {
      answered: row.answered,
      correct: row.correct ?? 0,
      avgTime: row.avg_time ?? 0,
      timeStd: row.time_std ?? 0,
      trend: []
    });
  }
  for (const row of trends) {
    const entry = out.get(row.module);
    if (entry !== undefined) {
      entry.trend.push({
        date: row.week,
        accuracy: row.answered > 0 ? row.correct / row.answered : 0
      });
    }
  }
  return out;
}

function expectMatchesBaseline(
  summaries: ModuleSummary[],
  raw: ReturnType<typeof getDb>['raw'],
  cutoff: number
): void {
  const expected = baseline(raw, cutoff);
  for (const s of summaries) {
    const exp = expected.get(s.module);
    if (exp === undefined) {
      expect(s.answered, `${s.module} answered`).toBe(0);
      expect(s.timeStd, `${s.module} timeStd`).toBe(0);
      continue;
    }
    expect(s.answered, `${s.module} answered`).toBe(exp.answered);
    expect(s.correct, `${s.module} correct`).toBe(exp.correct);
    expect(s.avgTime, `${s.module} avgTime`).toBeCloseTo(exp.avgTime, 6);
    expect(s.timeStd, `${s.module} timeStd`).toBeCloseTo(exp.timeStd, 6);
    expect(s.trend).toEqual(exp.trend);
  }
}

describe('module_daily_stats 触发器聚合', () => {
  it('INSERT/UPDATE/DELETE、会话级联删除、题目换模块/删除均保持与原始 SQL 等价', () => {
    const ctx = getDb();
    seedQuestions(ctx.raw);
    const now = Date.now();

    // 初始：3 条已判分（q1 对 10s、q2 错 20s、q3 对 30s）+ 1 条 q4 对 0s + 1 条未判分
    insertRecord(ctx.raw, 'r1', 's1', 'q1', 1, 10, now);
    insertRecord(ctx.raw, 'r2', 's2', 'q2', 0, 20, now);
    insertRecord(ctx.raw, 'r3', 's3', 'q3', 1, 30, now);
    insertRecord(ctx.raw, 'r4', 's4', 'q4', 1, 0, now);
    insertRecord(ctx.raw, 'r5', 's5', 'q5', null, 999, now);

    let summaries = moduleSummary(ctx, undefined);
    expectMatchesBaseline(summaries, ctx.raw, 0);
    const verbal = summaries.find((s) => s.module === 'verbal');
    expect(verbal).toMatchObject({ answered: 3, correct: 2, avgTime: 10 });
    expect(verbal?.timeStd).toBeCloseTo(Math.sqrt(200 / 3), 6);
    expect(summaries.find((s) => s.module === 'quantitative')).toMatchObject({
      answered: 1,
      correct: 1,
      avgTime: 30
    });
    // 未判分记录不进入汇总表
    const rawRows = ctx.raw
      .prepare('SELECT module, answered, correct, time_count FROM module_daily_stats ORDER BY module')
      .all() as Array<{ module: string; answered: number; correct: number; time_count: number }>;
    expect(rawRows).toEqual([
      { module: 'quantitative', answered: 1, correct: 1, time_count: 1 },
      { module: 'verbal', answered: 3, correct: 2, time_count: 3 }
    ]);

    // UPDATE：改判分与用时（r2 错→对，20→30 秒）
    ctx.raw
      .prepare('UPDATE answer_records SET is_correct = 1, time_spent_seconds = 30 WHERE id = ?')
      .run('r2');
    summaries = moduleSummary(ctx, undefined);
    expectMatchesBaseline(summaries, ctx.raw, 0);
    expect(summaries.find((s) => s.module === 'verbal')).toMatchObject({
      answered: 3,
      correct: 3
    });
    expect(summaries.find((s) => s.module === 'verbal')?.avgTime).toBeCloseTo(40 / 3, 6);

    // UPDATE：q4 用时 0 → 40 秒（均值/方差随记录变化）
    ctx.raw.prepare('UPDATE answer_records SET time_spent_seconds = 40 WHERE id = ?').run('r4');
    summaries = moduleSummary(ctx, undefined);
    expectMatchesBaseline(summaries, ctx.raw, 0);
    expect(summaries.find((s) => s.module === 'verbal')?.avgTime).toBeCloseTo(80 / 3, 6);

    // UPDATE：已判分 → 未判分（is_correct NULL）应从统计中移除
    ctx.raw.prepare('UPDATE answer_records SET is_correct = NULL WHERE id = ?').run('r2');
    summaries = moduleSummary(ctx, undefined);
    expectMatchesBaseline(summaries, ctx.raw, 0);
    expect(summaries.find((s) => s.module === 'verbal')).toMatchObject({
      answered: 2,
      correct: 2,
      avgTime: 25
    });

    // UPDATE：未判分 → 已判分重新计入
    ctx.raw
      .prepare("UPDATE answer_records SET is_correct = 0, time_spent_seconds = 50 WHERE id = 'r5'")
      .run();
    summaries = moduleSummary(ctx, undefined);
    expectMatchesBaseline(summaries, ctx.raw, 0);
    expect(summaries.find((s) => s.module === 'verbal')?.answered).toBe(3);

    // DELETE 单条记录
    ctx.raw.prepare("DELETE FROM answer_records WHERE id = 'r3'").run();
    summaries = moduleSummary(ctx, undefined);
    expectMatchesBaseline(summaries, ctx.raw, 0);
    expect(summaries.find((s) => s.module === 'quantitative')?.answered).toBe(0);

    // 题目换模块（verbal → quantitative）：q4 的历史记录迁移到 quantitative
    ctx.raw.prepare("UPDATE questions SET module = 'quantitative' WHERE id = 'q4'").run();
    summaries = moduleSummary(ctx, undefined);
    expectMatchesBaseline(summaries, ctx.raw, 0);
    expect(summaries.find((s) => s.module === 'quantitative')).toMatchObject({
      answered: 1,
      correct: 1,
      avgTime: 40
    });

    // 题目删除（级联删 answer_records）也要把对应汇总扣掉
    ctx.raw.prepare("DELETE FROM questions WHERE id = 'q1'").run();
    summaries = moduleSummary(ctx, undefined);
    expectMatchesBaseline(summaries, ctx.raw, 0);

    // 会话级联删除
    ctx.raw.prepare("DELETE FROM practice_sessions WHERE id = 's5'").run();
    summaries = moduleSummary(ctx, undefined);
    expectMatchesBaseline(summaries, ctx.raw, 0);

    // 删除全部后汇总表不残留 answered<=0 的行
    ctx.raw.prepare('DELETE FROM practice_sessions').run();
    ctx.raw.prepare('DELETE FROM questions').run();
    expect(
      (
        ctx.raw.prepare('SELECT COUNT(*) AS c FROM module_daily_stats').get() as { c: number }
      ).c
    ).toBe(0);
    expect(moduleSummary(ctx, undefined).every((s) => s.answered === 0)).toBe(true);
  });

  it('days 筛选保留精确 cutoff 边界：cutoff 当日走原始记录、更早整日走汇总表', () => {
    const ctx = getDb();
    seedQuestions(ctx.raw);
    const DAY = 86_400_000;
    const now = Date.now();
    // 10 天前（汇总表整日部分，不在 1 天内）
    insertRecord(ctx.raw, 'old', 's1', 'q1', 1, 10, now - 10 * DAY);
    // 36 小时前（早于 1 天 cutoff，应排除）
    insertRecord(ctx.raw, 'before', 's2', 'q2', 0, 20, now - 36 * 3_600_000);
    // 12 小时前（cutoff 之后，应包含）
    insertRecord(ctx.raw, 'mid', 's3', 'q3', 1, 30, now - 12 * 3_600_000);
    // 1 小时前（应包含）
    insertRecord(ctx.raw, 'recent', 's4', 'q4', 0, 50, now - 3_600_000);

    const cutoff = now - DAY;
    const summaries = moduleSummary(ctx, 1);
    expectMatchesBaseline(summaries, ctx.raw, cutoff);
    // verbal 在窗口内：q4（错 50s）1 题；q2 在 36h 前被排除
    expect(summaries.find((s) => s.module === 'verbal')).toMatchObject({
      answered: 1,
      correct: 0,
      avgTime: 50
    });
    expect(summaries.find((s) => s.module === 'quantitative')).toMatchObject({
      answered: 1,
      correct: 1,
      avgTime: 30
    });
    // 全量（无 days）包含 4 条
    const all = moduleSummary(ctx, undefined);
    expectMatchesBaseline(all, ctx.raw, 0);
    expect(all.find((s) => s.module === 'verbal')).toMatchObject({ answered: 3, correct: 1 });
  });

  it('v15 老库迁移到 v16 会建表、建触发器并从 answer_records 回填（重跑幂等）', () => {
    const first = getDb();
    seedQuestions(first.raw);
    const now = Date.now();
    insertRecord(first.raw, 'r1', 's1', 'q1', 1, 10, now);
    insertRecord(first.raw, 'r2', 's2', 'q2', 0, 20, now);
    insertRecord(first.raw, 'r3', 's3', 'q3', null, 30, now);
    // 模拟 v15 老库：去掉汇总表与触发器、回退版本号
    first.raw.exec(`
      DROP TRIGGER IF EXISTS answer_records_mds_insert;
      DROP TRIGGER IF EXISTS answer_records_mds_update;
      DROP TRIGGER IF EXISTS answer_records_mds_delete;
      DROP TRIGGER IF EXISTS questions_mds_delete;
      DROP TRIGGER IF EXISTS questions_mds_module_update;
      DROP TABLE IF EXISTS module_daily_stats;
    `);
    first.raw.pragma('user_version = 15', { simple: true });
    closeDb();

    // 重新打开触发 v16 迁移
    const ctx = getDb();
    expect(ctx.raw.pragma('user_version', { simple: true })).toBe(16);
    const rows = ctx.raw
      .prepare('SELECT module, answered, correct, time_count FROM module_daily_stats ORDER BY module')
      .all() as Array<{ module: string; answered: number; correct: number; time_count: number }>;
    expect(rows).toEqual([
      { module: 'verbal', answered: 2, correct: 1, time_count: 2 }
    ]);
    expectMatchesBaseline(moduleSummary(ctx, undefined), ctx.raw, 0);

    // 回填后触发器已生效：新增一条记录会立即计入
    insertRecord(ctx.raw, 'r4', 's4', 'q4', 1, 40, now);
    expectMatchesBaseline(moduleSummary(ctx, undefined), ctx.raw, 0);

    // 再次回退到 v15 重跑迁移：先清空再回填，不重复计数
    ctx.raw.pragma('user_version = 15', { simple: true });
    closeDb();
    const again = getDb();
    const count = (
      again.raw
        .prepare('SELECT SUM(answered) AS c FROM module_daily_stats')
        .get() as { c: number }
    ).c;
    expect(count).toBe(3);
    expectMatchesBaseline(moduleSummary(again, undefined), again.raw, 0);
  });
});
