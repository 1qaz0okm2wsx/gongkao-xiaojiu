/**
 * tests/scoringDeferred.test.ts — F-9 延期判分（deferred）未判分时 scoreSession.percent 不能返回 0（真实 SQLite）。
 *
 * 口径：未作答仍按 0 分计入分母（已交卷口径不变）；
 * 已作答但未判分（is_correct 为 NULL，延期判分未交卷）或完全未作答 → percent 为 null。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SaveQuestionReq } from '@main/ipc/contract';

vi.mock('electron', () => ({}));

import { closeDb, getDb } from '@main/db/client';
import { deleteQuestions, saveQuestion } from '@main/services/questionService';
import { finishSession, saveAnswer, startSession } from '@main/services/sessionService';
import { scoreSession } from '@main/services/scoring';

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-scoring-deferred-'));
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

function choiceReq(stem: string): SaveQuestionReq {
  return {
    id: undefined,
    stem,
    type: 'single_choice',
    options: { A: '甲', B: '乙', C: '丙', D: '丁' },
    correctAnswer: ['A'],
    explanation: '解析略',
    module: 'verbal',
    subModule: '主旨概括',
    difficulty: 3,
    source: 'F9延期判分测试',
    year: 2025,
    cognitiveLevel: 'understand',
    material: null,
    groupId: null,
    tags: []
  };
}

function answer(ctx: ReturnType<typeof getDb>, sessionId: string, questionId: string, value: string): void {
  saveAnswer(ctx, {
    sessionId,
    questionId,
    userAnswer: value,
    timeSpentSeconds: 10,
    markedUncertain: false,
    markedFavorite: false
  });
}

describe('F-9 延期判分未判分时不返回 0 分', () => {
  it('deferred 未交卷：已作答 2 题均未判分 → percent 为 null；交卷统一判分后 → 50', () => {
    const ctx = getDb();
    const q1 = mustSave(saveQuestion(ctx, choiceReq('F9 延期判分题一')));
    const q2 = mustSave(saveQuestion(ctx, choiceReq('F9 延期判分题二')));
    const s = startSession(ctx, {
      mode: 'paper',
      title: 'F9 延期判分卷',
      questionIds: [q1, q2],
      gradingMode: 'deferred'
    });
    answer(ctx, s.sessionId, q1, 'A'); // 对
    answer(ctx, s.sessionId, q2, 'B'); // 错

    const before = scoreSession(ctx, s.sessionId);
    expect(before?.answeredQuestions).toBe(2);
    expect(before?.gradedQuestions).toBe(0);
    expect(before?.percent).toBeNull();

    finishSession(ctx, s.sessionId);
    const after = scoreSession(ctx, s.sessionId);
    expect(after?.answeredQuestions).toBe(2);
    expect(after?.gradedQuestions).toBe(2);
    expect(after?.percent).toBe(50);

    deleteQuestions(ctx, [q1, q2]);
  });

  it('未作答仍按 0 分计入分母：deferred 交卷后 1 答 1 未答 → 50', () => {
    const ctx = getDb();
    const q1 = mustSave(saveQuestion(ctx, choiceReq('F9 延期判分半答题一')));
    const q2 = mustSave(saveQuestion(ctx, choiceReq('F9 延期判分半答题二')));
    const s = startSession(ctx, {
      mode: 'paper',
      title: 'F9 延期判分半答卷',
      questionIds: [q1, q2],
      gradingMode: 'deferred'
    });
    answer(ctx, s.sessionId, q1, 'A'); // 对；q2 未作答

    finishSession(ctx, s.sessionId);
    const after = scoreSession(ctx, s.sessionId);
    expect(after?.answeredQuestions).toBe(1);
    expect(after?.gradedQuestions).toBe(1);
    // 未作答仍占满分分母：1/2 → 50（不是按已判分题 1/1 → 100）
    expect(after?.percent).toBe(50);

    deleteQuestions(ctx, [q1, q2]);
  });

  it('完全未作答的场次 → percent 为 null（不再是 0 分）', () => {
    const ctx = getDb();
    const q1 = mustSave(saveQuestion(ctx, choiceReq('F9 空场次题一')));
    const q2 = mustSave(saveQuestion(ctx, choiceReq('F9 空场次题二')));
    const s = startSession(ctx, {
      mode: 'sequential',
      title: 'F9 空场次',
      questionIds: [q1, q2]
    });
    const score = scoreSession(ctx, s.sessionId);
    expect(score?.answeredQuestions).toBe(0);
    expect(score?.gradedQuestions).toBe(0);
    expect(score?.percent).toBeNull();
    deleteQuestions(ctx, [q1, q2]);
  });
});
