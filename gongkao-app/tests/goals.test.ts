/**
 * tests/goals.test.ts — 学习目标与统计快照（粉笔「我的 vs 目标」体系）集成测试。
 *
 * 覆盖：
 * - study_goals 单行 upsert（默认值 / 保存 / 再读取）
 * - moduleGoalGaps 达成分析（目标正确率 / 我的正确率 / 差距 / 已做题数）
 * - 交卷写入 stats_snapshots（预测分趋势数据源）
 * - scoreTrend 时间序列
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SaveQuestionReq } from '@main/ipc/contract';

vi.mock('electron', () => ({}));

import { closeDb, getDb } from '@main/db/client';
import { XINGCE_MODULES } from '@shared/types';
import { deleteQuestions, saveQuestion } from '@main/services/questionService';
import { finishSession, saveAnswer, startSession } from '@main/services/sessionService';
import {
  getStudyGoal,
  moduleGoalGaps,
  saveStudyGoal,
  scoreTrend
} from '@main/services/goalService';

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-goals-test-'));
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'test.db');
});

afterAll(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  rmSync(tmpDir, { recursive: true, force: true });
});

function mustSave(res: { id: string } | 'duplicate'): string {
  if (res === 'duplicate') throw new Error('测试数据意外命中查重');
  return res.id;
}

function choiceReq(overrides: Partial<SaveQuestionReq> & { stem: string }): SaveQuestionReq {
  return {
    id: undefined,
    type: 'single_choice',
    options: { A: '甲', B: '乙', C: '丙', D: '丁' },
    correctAnswer: ['A'],
    explanation: '解析略',
    module: 'verbal',
    subModule: '主旨概括',
    difficulty: 3,
    source: '目标测试',
    year: 2025,
    cognitiveLevel: 'understand',
    material: null,
    groupId: null,
    tags: [],
    ...overrides
  };
}

describe('study_goals 学习目标（真实 SQLite）', () => {
  it('未设置时返回粉笔默认值；保存后读取一致；重复保存 upsert 不产生第二行', () => {
    const ctx = getDb();
    // 默认值
    const initial = getStudyGoal(ctx);
    expect(initial.targetScore).toBe(70);
    expect(initial.moduleTargets['verbal']).toBe(0.82);
    expect(initial.moduleTargets['data_analysis']).toBe(0.88);
    expect(initial.examDate).toBeNull();

    // 保存自定义目标
    saveStudyGoal(ctx, {
      targetScore: 75,
      moduleTargets: { verbal: 0.85, quantitative: 0.7 },
      examDate: null
    });
    const saved = getStudyGoal(ctx);
    expect(saved.targetScore).toBe(75);
    expect(saved.moduleTargets['verbal']).toBe(0.85);
    expect(saved.moduleTargets['quantitative']).toBe(0.7);
    expect(saved.updatedAt).toBeGreaterThan(0);

    // 再保存：upsert，全表仍只有一行
    saveStudyGoal(ctx, { targetScore: 80, moduleTargets: { verbal: 0.9 }, examDate: 1735689600000 });
    const count = ctx.raw.prepare('SELECT COUNT(*) AS c FROM study_goals').get() as { c: number };
    expect(count.c).toBe(1);
    expect(getStudyGoal(ctx).targetScore).toBe(80);
    expect(getStudyGoal(ctx).examDate).toBe(1735689600000);
  });
});

describe('moduleGoalGaps 我的 vs 目标 达成分析（真实 SQLite）', () => {
  it('有作答的模块给出正确率与差距；未配置目标的模块用默认目标兜底', () => {
    const ctx = getDb();
    saveStudyGoal(ctx, { targetScore: 75, moduleTargets: { verbal: 0.8 }, examDate: null });

    // verbal 两题：一对一错 → 正确率 50%
    const q1 = mustSave(saveQuestion(ctx, choiceReq({ stem: '目标分析言语题一' })));
    const q2 = mustSave(saveQuestion(ctx, choiceReq({ stem: '目标分析言语题二' })));
    const s = startSession(ctx, { mode: 'sequential', title: '目标分析卷', questionIds: [q1, q2] });
    saveAnswer(ctx, {
      sessionId: s.sessionId, questionId: q1, userAnswer: 'A',
      timeSpentSeconds: 10, markedUncertain: false, markedFavorite: false
    });
    saveAnswer(ctx, {
      sessionId: s.sessionId, questionId: q2, userAnswer: 'B',
      timeSpentSeconds: 10, markedUncertain: false, markedFavorite: false
    });

    const gaps = moduleGoalGaps(ctx);
    const verbal = gaps.find((g) => g.module === 'verbal');
    expect(verbal).toBeDefined();
    expect(verbal?.myAccuracy).toBeCloseTo(0.5, 5);
    expect(verbal?.targetAccuracy).toBe(0.8);
    expect(verbal?.gap).toBeCloseTo(0.3, 5);
    expect(verbal?.answered).toBe(2);

    // 未配置目标且无作答的模块：目标用默认值（quantitative 默认 0.65），正确率 0
    const quant = gaps.find((g) => g.module === 'quantitative');
    expect(quant?.targetAccuracy).toBe(0.65);
    expect(quant?.myAccuracy).toBe(0);

    deleteQuestions(ctx, [q1, q2]);
  });
});

describe('stats_snapshots 交卷快照（真实 SQLite）', () => {
  it('交卷写入一行 session_end 快照，scoreTrend 可读时间序列', () => {
    const ctx = getDb();
    const before = ctx.raw.prepare("SELECT COUNT(*) AS c FROM stats_snapshots WHERE kind='session_end'").get() as { c: number };

    const q1 = mustSave(saveQuestion(ctx, choiceReq({ stem: '快照测试题一' })));
    const q2 = mustSave(saveQuestion(ctx, choiceReq({ stem: '快照测试题二' })));
    const s = startSession(ctx, { mode: 'sequential', title: '快照卷', questionIds: [q1, q2] });
    // 一对一错 → 本场得分 50
    saveAnswer(ctx, {
      sessionId: s.sessionId, questionId: q1, userAnswer: 'A',
      timeSpentSeconds: 10, markedUncertain: false, markedFavorite: false
    });
    saveAnswer(ctx, {
      sessionId: s.sessionId, questionId: q2, userAnswer: 'B',
      timeSpentSeconds: 10, markedUncertain: false, markedFavorite: false
    });
    finishSession(ctx, s.sessionId);

    const after = ctx.raw.prepare("SELECT COUNT(*) AS c FROM stats_snapshots WHERE kind='session_end'").get() as { c: number };
    expect(after.c).toBe(before.c + 1);

    // 最新快照内容
    const latest = ctx.raw
      .prepare("SELECT * FROM stats_snapshots WHERE session_id = ? ORDER BY captured_at DESC LIMIT 1")
      .get(s.sessionId) as {
      session_score: number; total_answers: number; total_correct: number; module_vector: string;
    } | undefined;
    expect(latest).toBeDefined();
    expect(latest?.session_score).toBe(50);
    expect(latest?.total_correct).toBeGreaterThan(0);
    const vector = JSON.parse(latest?.module_vector ?? '{}') as Record<string, { accuracy: number }>;
    expect(vector['verbal']?.accuracy).toBeCloseTo(0.5, 5);

    // 趋势序列可读且按时间升序
    const trend = scoreTrend(ctx, 50);
    expect(trend.length).toBeGreaterThan(0);
    for (let i = 1; i < trend.length; i += 1) {
      expect(trend[i]?.capturedAt ?? 0).toBeGreaterThanOrEqual(trend[i - 1]?.capturedAt ?? 0);
    }

    deleteQuestions(ctx, [q1, q2]);
  });

  it('scoreTrend 超过 limit 时返回最近 N 条（而不是最早 N 条）', () => {
    const ctx = getDb();
    // 隔离：清掉前面用例写入的快照，避免它们的时间戳混入本次断言
    ctx.raw.exec('DELETE FROM stats_snapshots');
    const insert = ctx.raw.prepare(
      `INSERT INTO stats_snapshots
         (id, kind, score_estimate, total_answers, total_correct, session_id, session_score, module_vector, captured_at)
       VALUES (?, 'session_end', 50, 10, 5, NULL, 50, '{}', ?)`
    );
    const tx = ctx.raw.transaction(() => {
      for (let i = 0; i < 150; i += 1) insert.run(`trend-${i}`, 1_000 + i);
    });
    tx();

    // 库里可能已有前面用例写入的快照：只取最近 100 条，且末条必须是最大的 captured_at
    const trend = scoreTrend(ctx, 100);
    expect(trend.length).toBe(100);
    expect(trend[trend.length - 1]?.capturedAt).toBe(1_149);
    expect(trend[0]?.capturedAt).toBe(1_050);
    for (let i = 1; i < trend.length; i += 1) {
      expect(trend[i]?.capturedAt ?? 0).toBeGreaterThanOrEqual(trend[i - 1]?.capturedAt ?? 0);
    }

    ctx.raw.prepare("DELETE FROM stats_snapshots WHERE id LIKE 'trend-%'").run();
  });
});

describe('F-4 moduleGoalGaps / scoreTrend 时间筛选（days，真实 SQLite）', () => {
  it('moduleGoalGaps(days) 只统计窗口内作答；缺省统计全量', () => {
    const ctx = getDb();
    // 隔离：清掉前面用例留下的作答记录（本用例独占 answer_records 口径）
    ctx.raw.exec('DELETE FROM answer_records');
    ctx.raw.exec('DELETE FROM question_latest_outcome');
    saveStudyGoal(ctx, { targetScore: 75, moduleTargets: { verbal: 0.8 }, examDate: null });

    const q1 = mustSave(saveQuestion(ctx, choiceReq({ stem: 'F4时间窗言语题一' })));
    const q2 = mustSave(saveQuestion(ctx, choiceReq({ stem: 'F4时间窗言语题二' })));
    const s = startSession(ctx, { mode: 'sequential', title: 'F4时间窗卷', questionIds: [q1, q2] });
    // q1 答对、q2 答错
    saveAnswer(ctx, {
      sessionId: s.sessionId, questionId: q1, userAnswer: 'A',
      timeSpentSeconds: 10, markedUncertain: false, markedFavorite: false
    });
    saveAnswer(ctx, {
      sessionId: s.sessionId, questionId: q2, userAnswer: 'B',
      timeSpentSeconds: 10, markedUncertain: false, markedFavorite: false
    });
    // 把 q2 的作答时间改到 10 天前：近 7 天窗口只剩 q1（答对）
    ctx.raw
      .prepare('UPDATE answer_records SET answered_at = ? WHERE question_id = ?')
      .run(Date.now() - 10 * 86_400_000, q2);

    const recent = moduleGoalGaps(ctx, 7).find((g) => g.module === 'verbal');
    expect(recent?.answered).toBe(1);
    expect(recent?.myAccuracy).toBeCloseTo(1, 5);
    expect(recent?.gap).toBeCloseTo(-0.2, 5);

    const all = moduleGoalGaps(ctx).find((g) => g.module === 'verbal');
    expect(all?.answered).toBe(2);
    expect(all?.myAccuracy).toBeCloseTo(0.5, 5);
    expect(all?.gap).toBeCloseTo(0.3, 5);

    deleteQuestions(ctx, [q1, q2]);
  });

  it('scoreTrend(limit, days) 先按 captured_at 过滤再 LIMIT', () => {
    const ctx = getDb();
    ctx.raw.exec('DELETE FROM stats_snapshots');
    const insert = ctx.raw.prepare(
      `INSERT INTO stats_snapshots
         (id, kind, score_estimate, total_answers, total_correct, session_id, session_score, module_vector, captured_at)
       VALUES (?, 'session_end', 50, 10, 5, NULL, 50, '{}', ?)`
    );
    const now = Date.now();
    const old = now - 10 * 86_400_000;
    [old - 2, old - 1, old].forEach((t, i) => insert.run(`f4-old-${i}`, t));
    [now - 3000, now - 2000, now - 1000].forEach((t, i) => insert.run(`f4-new-${i}`, t));

    // 近 7 天：只剩 3 条新快照
    expect(scoreTrend(ctx, 100, 7).map((p) => p.capturedAt)).toEqual([
      now - 3000,
      now - 2000,
      now - 1000
    ]);
    // limit 作用于过滤后的结果：取最近 2 条
    expect(scoreTrend(ctx, 2, 7).map((p) => p.capturedAt)).toEqual([now - 2000, now - 1000]);
    // 缺省 days = 全量 6 条
    expect(scoreTrend(ctx, 100)).toHaveLength(6);
    ctx.raw.exec('DELETE FROM stats_snapshots');
  });
});

describe('F-8 moduleGoalGaps 只为 6 个行测模块输出目标（不再伪造申论目标）', () => {
  it('返回恰好 XINGCE_MODULES 顺序的 6 行，无 shenlun_* 假数据', () => {
    const ctx = getDb();
    const gaps = moduleGoalGaps(ctx);
    expect(gaps).toHaveLength(6);
    expect(gaps.map((g) => g.module)).toEqual([...XINGCE_MODULES]);
    expect(gaps.some((g) => g.module.startsWith('shenlun_'))).toBe(false);
    expect(gaps.every((g) => g.targetAccuracy > 0)).toBe(true);
  });
});
