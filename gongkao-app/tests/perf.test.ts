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
import { rebuildLatestOutcomes } from '@main/services/latestOutcome';

/**
 * 性能预算（宽阈值）：这些用例的目的是**防数量级劣化**（例如从 100ms 退到 10s），
 * 而不是卡在紧边界。历史教训：200ms 阈值在多文件并行跑测试、机器负载抖动时
 * 会产生假失败（实测同一份代码 127ms / 204ms 波动），把 CI 弄红却没有真实回归。
 * 物化表与 SQL 聚合落地后，5 万作答实测 71~130ms，600ms 仍有足够的安全边际。
 */
const PERF_BUDGET_MS = 600;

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
  // 直插 answer_records 绕过了 saveAnswer，物化表需重建一次（等价于真实库启动时的迁移回填）。
  // 不重建会让 wrongQuestionPool / scopeQuestionIds 等查询读到空表，性能与正确性断言都会失真。
  rebuildLatestOutcomes(ctx);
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

  it('EXPLAIN：错题池走 question_latest_outcome 的 is_correct 索引（不扫 answer_records）', () => {
    const plan = getDb()
      .raw.prepare(
        `EXPLAIN QUERY PLAN SELECT qlo.question_id FROM question_latest_outcome qlo
         JOIN questions q ON q.id = qlo.question_id
         WHERE qlo.is_correct = 0 ORDER BY qlo.answered_at DESC LIMIT 20`
      )
      .all() as Array<{ detail: string }>;
    // 关键回归保护：物化表建立前这里是 SCAN answer_records USING INDEX（全表按索引顺序扫）
    expect(plan.some((p) => p.detail.includes('answer_records'))).toBe(false);
    expect(
      plan.some(
        (p) =>
          p.detail.includes('question_latest_outcome_correct_idx') ||
          p.detail.includes('question_latest_outcome_answered_idx') ||
          p.detail.includes('PRIMARY KEY')
      )
    ).toBe(true);
  });

  it('EXPLAIN：会话恢复按 session+question 走唯一索引', () => {
    const plan = getDb()
      .raw.prepare(
        `EXPLAIN QUERY PLAN SELECT * FROM answer_records WHERE session_id = 's1' ORDER BY question_id`
      )
      .all() as Array<{ detail: string }>;
    expect(plan.some((p) => p.detail.includes('answer_records_session_question_uq'))).toBe(true);
  });

  it('题库分页 < 600ms（1 万题，第 1 页）', async () => {
    const t0 = Date.now();
    const res = await listQuestions(getDb(), { page: 1, pageSize: 20, filters: {} });
    const ms = Date.now() - t0;
    console.info(`[perf] listQuestions 1w rows: ${ms}ms, total=${res.total}`);
    expect(ms).toBeLessThan(PERF_BUDGET_MS);
  });

  it('模块正确率聚合 < 600ms（5 万作答）', () => {
    const t0 = Date.now();
    const res = moduleSummary(getDb(), undefined);
    const ms = Date.now() - t0;
    console.info(`[perf] moduleSummary 5w records: ${ms}ms, modules=${res.length}`);
    expect(res.length).toBeGreaterThan(0);
    expect(ms).toBeLessThan(PERF_BUDGET_MS);
  });

  it('错因分布聚合 < 600ms（5 万作答）', () => {
    const t0 = Date.now();
    const res = errorDistribution(getDb(), undefined, 'all');
    const ms = Date.now() - t0;
    console.info(`[perf] errorDistribution 5w records: ${ms}ms, items=${res.length}`);
    expect(ms).toBeLessThan(PERF_BUDGET_MS);
  });

  it('错题池 < 600ms（5 万作答，走物化表）', () => {
    const t0 = Date.now();
    const res = wrongQuestionPool(getDb(), 20);
    const ms = Date.now() - t0;
    console.info(`[perf] wrongQuestionPool 5w records: ${ms}ms, ids=${res.length}`);
    expect(ms).toBeLessThan(PERF_BUDGET_MS);
  });
});
