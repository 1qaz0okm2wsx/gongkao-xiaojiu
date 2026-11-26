/**
 * tests/perf.test.ts — 万级数据性能回归。
 *
 * 用 GONGKAO_DB_PATH 指向临时库（与 dbIntegration 同模式），raw SQL 事务批量灌入
 * 1 万题 + 5 万作答记录，然后：
 * 1. EXPLAIN QUERY PLAN 断言高频查询走索引（确定性，防回归掉索引）；
 * 2. 服务层关键查询计时（宽阈值 200ms，仅防数量级劣化）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));

import { closeDb, getDb } from '@main/db/client';
import { listQuestions } from '@main/services/questionService';
import { errorDistribution, moduleSummary } from '@main/services/analytics';
import { wrongQuestionPool } from '@main/services/sessionService';

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-perf-'));
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'perf.db');
});

afterAll(() => {
  closeDb();
  rmSync(tmpDir, { recursive: true, force: true });
});

/** 事务批量灌数：i_n = 第 i 批第 n 题，模块/题型均匀分布 */
function seed(nQuestions: number, nRecords: number): void {
  const ctx = getDb();
  const insQ = ctx.raw.prepare(
    `INSERT INTO questions (id, stem, type, module, sub_module, difficulty, options, correct_answer,
      explanation, fingerprint, source, created_at, updated_at)
     VALUES (?, ?, ?, ?, '', ?, ?, ?, '', ?, ?, ?, ?)`
  );
  const insR = ctx.raw.prepare(
    `INSERT INTO answer_records (id, session_id, question_id, user_answer, is_correct, time_spent_seconds,
      marked_uncertain, marked_favorite, answered_at)
     VALUES (?, ?, ?, ?, ?, 20, 0, ?, ?)`
  );
  const insS = ctx.raw.prepare(
    `INSERT INTO practice_sessions (id, mode, question_ids, started_at)
     VALUES (?, 'practice', ?, ?)`
  );
  const types = ['single_choice', 'multiple_choice', 'true_false', 'fill_blank'];
  const modules = ['verbal', 'quant', 'judgment', 'data', 'common', 'shenlun_essay'];
  ctx.orm.transaction(() => {
    for (let s = 0; s < Math.ceil(nRecords / 50); s += 1) {
      insS.run(`s${s}`, JSON.stringify([`q${s % nQuestions}`]), Date.now() - s * 5000);
    }
    for (let i = 0; i < nQuestions; i += 1) {
      insQ.run(
        `q${i}`,
        `第 ${i} 题题干`,
        types[i % types.length],
        modules[i % modules.length],
        (i % 5) + 1,
        '{"A":"甲","B":"乙","C":"丙","D":"丁"}',
        'A',
        `fp-${i}`,
        i % 3 === 0 ? '导入' : '',
        Date.now() - i * 1000,
        Date.now() - i * 1000
      );
    }
    for (let j = 0; j < nRecords; j += 1) {
      const qIdx = j % nQuestions;
      insR.run(
        `r${j}`,
        `s${Math.floor(j / 50)}`,
        `q${qIdx}`,
        j % 4 === 0 ? null : '"A"',
        j % 4 === 0 ? null : j % 3 === 0 ? 0 : 1,
        j % 10 === 0 ? 1 : 0,
        Date.now() - j * 500
      );
    }
  });
}

describe('万级数据性能回归', () => {
  beforeAll(() => {
    seed(10_000, 50_000);
  });

  it('EXPLAIN：模块聚合走 questions_module 复合索引', () => {
    const plan = getDb()
      .raw.prepare(
        `EXPLAIN QUERY PLAN SELECT module, COUNT(*) FROM questions GROUP BY module`
      )
      .all() as Array<{ detail: string }>;
    expect(plan.some((p) => p.detail.includes('questions_module_sub_diff_idx'))).toBe(true);
  });

  it('EXPLAIN：错题池查询走 favorite 或 session 索引（不全表扫 questions）', () => {
    const plan = getDb()
      .raw.prepare(
        `EXPLAIN QUERY PLAN SELECT ar.question_id FROM answer_records ar
         WHERE ar.marked_favorite = 1 AND ar.is_correct = 0`
      )
      .all() as Array<{ detail: string }>;
    expect(plan.some((p) => p.detail.includes('SCAN answer_records'))).toBe(false);
  });

  it('EXPLAIN：会话恢复按 session+question 走唯一索引', () => {
    const plan = getDb()
      .raw.prepare(
        `EXPLAIN QUERY PLAN SELECT * FROM answer_records WHERE session_id = 's1' ORDER BY question_id`
      )
      .all() as Array<{ detail: string }>;
    expect(plan.some((p) => p.detail.includes('answer_records_session_question_uq'))).toBe(true);
  });

  it('题库分页 < 200ms（1 万题，第 1 页）', async () => {
    const t0 = Date.now();
    const res = await listQuestions(getDb(), { page: 1, pageSize: 20, filters: {} });
    const ms = Date.now() - t0;
    console.info(`[perf] listQuestions 1w rows: ${ms}ms, total=${res.total}`);
    expect(ms).toBeLessThan(200);
  });

  it('模块正确率聚合 < 200ms（5 万作答）', () => {
    const t0 = Date.now();
    const res = moduleSummary(getDb(), undefined);
    const ms = Date.now() - t0;
    console.info(`[perf] moduleSummary 5w records: ${ms}ms, modules=${res.length}`);
    expect(res.length).toBeGreaterThan(0);
    expect(ms).toBeLessThan(200);
  });

  it('错因分布聚合 < 200ms（5 万作答）', () => {
    const t0 = Date.now();
    const res = errorDistribution(getDb(), undefined, 'all');
    const ms = Date.now() - t0;
    console.info(`[perf] errorDistribution 5w records: ${ms}ms, items=${res.length}`);
    expect(ms).toBeLessThan(200);
  });

  it('错题池 < 200ms（5 万作答）', () => {
    const t0 = Date.now();
    const res = wrongQuestionPool(getDb(), 20);
    const ms = Date.now() - t0;
    console.info(`[perf] wrongQuestionPool 5w records: ${ms}ms, ids=${res.length}`);
    expect(ms).toBeLessThan(200);
  });
});
