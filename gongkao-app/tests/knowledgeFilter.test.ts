/**
 * tests/knowledgeFilter.test.ts — 错题本时间筛选与「订正自动移除」开关（粉笔错题页交互）集成测试。
 *
 * 覆盖：
 * - wrongAutoRemove=true（默认）：订正答对后自动移出错题
 * - wrongAutoRemove=false：曾经错过就保留（即使后来做对）
 * - sinceMs 时间筛选：只统计指定时间之后的记录
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SaveQuestionReq } from '@main/ipc/contract';

vi.mock('electron', () => ({}));

import { closeDb, getDb } from '@main/db/client';
import { deleteQuestions, listQuestions, saveQuestion } from '@main/services/questionService';
import { saveAnswer, startSession } from '@main/services/sessionService';
import { knowledgeCounts } from '@main/services/analytics';
import { setWrongBookOverride } from '@main/services/wrongBookService';

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-kf-test-'));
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
    module: 'quantitative',
    subModule: '数量关系',
    difficulty: 3,
    source: '筛选测试',
    year: 2025,
    cognitiveLevel: 'understand',
    material: null,
    groupId: null,
    tags: [],
    ...overrides
  };
}

function wrongCount(rows: Array<{ count: number }>): number {
  return rows.reduce((s, r) => s + r.count, 0);
}

describe('错题本口径开关与时间筛选（真实 SQLite）', () => {
  it('wrongAutoRemove=true：订正答对后自动移出；false：曾经错过仍保留', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, choiceReq({ stem: '开关测试：先错后对的题' })));

    // 第一场：答错
    const s1 = startSession(ctx, { mode: 'sequential', title: '首错卷', questionIds: [q] });
    saveAnswer(ctx, {
      sessionId: s1.sessionId, questionId: q, userAnswer: 'B',
      timeSpentSeconds: 10, markedUncertain: false, markedFavorite: false
    });

    // 此时两种口径都应有 1 道错题
    expect(wrongCount(knowledgeCounts(ctx, 'wrong'))).toBe(1);
    expect(wrongCount(knowledgeCounts(ctx, 'wrong', { wrongAutoRemove: false }))).toBe(1);

    // 第二场：订正答对
    const s2 = startSession(ctx, { mode: 'sequential', title: '订正卷', questionIds: [q] });
    saveAnswer(ctx, {
      sessionId: s2.sessionId, questionId: q, userAnswer: 'A',
      timeSpentSeconds: 10, markedUncertain: false, markedFavorite: false
    });

    // 自动移除（默认）：最近一次答对 → 移出错题本
    expect(wrongCount(knowledgeCounts(ctx, 'wrong'))).toBe(0);
    // 关闭自动移除：曾经错过 → 仍保留
    expect(wrongCount(knowledgeCounts(ctx, 'wrong', { wrongAutoRemove: false }))).toBe(1);

    deleteQuestions(ctx, [q]);
  });

  it('逐题覆盖：答对后可选择保留或移出错题本', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, choiceReq({ stem: '逐题覆盖：先错后对' })));
    const s1 = startSession(ctx, { mode: 'sequential', title: '覆盖首错', questionIds: [q] });
    saveAnswer(ctx, {
      sessionId: s1.sessionId, questionId: q, userAnswer: 'B',
      timeSpentSeconds: 10, markedUncertain: false, markedFavorite: false
    });
    const s2 = startSession(ctx, { mode: 'sequential', title: '覆盖订正', questionIds: [q] });
    saveAnswer(ctx, {
      sessionId: s2.sessionId, questionId: q, userAnswer: 'A',
      timeSpentSeconds: 10, markedUncertain: false, markedFavorite: false
    });
    // 答对后默认自动移出
    expect(wrongCount(knowledgeCounts(ctx, 'wrong'))).toBe(0);
    // 选择保留：即使最近一次答对，仍在错题本
    setWrongBookOverride(ctx, q, 'kept');
    expect(wrongCount(knowledgeCounts(ctx, 'wrong'))).toBe(1);
    expect(wrongCount(knowledgeCounts(ctx, 'wrong', { wrongAutoRemove: false }))).toBe(1);
    // 错题本列表（question:list wrongOnly）必须与统计同口径：
    // 否则「保留」后页面仍显示 0 道，用户会以为选项没生效。
    const keptList = listQuestions(ctx, {
      page: 1,
      pageSize: 20,
      filters: { wrongOnly: true, knowledgeKind: 'wrong', wrongAutoRemove: true }
    });
    expect(keptList.total).toBe(1);
    expect(keptList.items.map((item) => item.id)).toContain(q);
    // 关闭「订正自动移出」：最近一次答对也仍在列表里
    const noAutoRemove = listQuestions(ctx, {
      page: 1,
      pageSize: 20,
      filters: { wrongOnly: true, knowledgeKind: 'wrong', wrongAutoRemove: false }
    });
    expect(noAutoRemove.total).toBe(1);
    // 选择移出：即使关闭自动移除，也不再出现
    setWrongBookOverride(ctx, q, 'removed');
    expect(wrongCount(knowledgeCounts(ctx, 'wrong'))).toBe(0);
    expect(wrongCount(knowledgeCounts(ctx, 'wrong', { wrongAutoRemove: false }))).toBe(0);
    expect(
      listQuestions(ctx, {
        page: 1,
        pageSize: 20,
        filters: { wrongOnly: true, knowledgeKind: 'wrong', wrongAutoRemove: false }
      }).total
    ).toBe(0);
    // 再答错：覆盖自动失效，重新进错题本
    const s3 = startSession(ctx, { mode: 'sequential', title: '覆盖再错', questionIds: [q] });
    saveAnswer(ctx, {
      sessionId: s3.sessionId, questionId: q, userAnswer: 'B',
      timeSpentSeconds: 10, markedUncertain: false, markedFavorite: false
    });
    expect(wrongCount(knowledgeCounts(ctx, 'wrong'))).toBe(1);
    deleteQuestions(ctx, [q]);
  });

  it('sinceMs 时间筛选：只统计该时间之后的错题记录', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, choiceReq({ stem: '时间筛选：错题' })));
    const s = startSession(ctx, { mode: 'sequential', title: '时间卷', questionIds: [q] });
    saveAnswer(ctx, {
      sessionId: s.sessionId, questionId: q, userAnswer: 'B',
      timeSpentSeconds: 10, markedUncertain: false, markedFavorite: false
    });

    // 全部时间：1 道错题
    expect(wrongCount(knowledgeCounts(ctx, 'wrong'))).toBe(1);
    // sinceMs = 现在+1秒（未来）：记录在其之前 → 0 道
    expect(wrongCount(knowledgeCounts(ctx, 'wrong', { sinceMs: Date.now() + 1000 }))).toBe(0);
    // sinceMs = 1 小时前：记录在其之后 → 1 道
    expect(wrongCount(knowledgeCounts(ctx, 'wrong', { sinceMs: Date.now() - 3600_000 }))).toBe(1);
    // wrongAutoRemove=false + 未来时间：0 道（时间过滤同样生效）
    expect(
      wrongCount(knowledgeCounts(ctx, 'wrong', { sinceMs: Date.now() + 1000, wrongAutoRemove: false }))
    ).toBe(0);

    deleteQuestions(ctx, [q]);
  });

  it('收藏与笔记的时间筛选同样生效', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, choiceReq({ stem: '时间筛选：收藏题' })));
    const s = startSession(ctx, { mode: 'sequential', title: '收藏卷', questionIds: [q] });
    saveAnswer(ctx, {
      sessionId: s.sessionId, questionId: q, userAnswer: 'A',
      timeSpentSeconds: 10, markedUncertain: false, markedFavorite: true
    });

    expect(wrongCount(knowledgeCounts(ctx, 'favorite'))).toBe(1);
    expect(wrongCount(knowledgeCounts(ctx, 'favorite', { sinceMs: Date.now() + 1000 }))).toBe(0);
    expect(wrongCount(knowledgeCounts(ctx, 'favorite', { sinceMs: Date.now() - 3600_000 }))).toBe(1);

    deleteQuestions(ctx, [q]);
  });
});
