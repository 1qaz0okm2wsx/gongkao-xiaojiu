/**
 * tests/sessionClearAnswer.test.ts — 延期判分“明确清空答案”与暂停持久化。
 *
 * 回归：多选题取消全部选项后，主进程不能把 [] 当成“仅浏览”而保留旧答案；
 * 交卷必须按未作答处理，不能按旧答案判分。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SaveQuestionReq } from '@main/ipc/contract';

vi.mock('electron', () => ({}));

import { closeDb, getDb } from '@main/db/client';
import { queryOne } from '@main/db/sql';
import { saveQuestion } from '@main/services/questionService';
import {
  finishSession,
  getSession,
  saveAnswer,
  setSessionPaused,
  startSession
} from '@main/services/sessionService';

let tmpDir: string;
let seq = 0;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-clear-answer-'));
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

function multipleChoice(stem: string): SaveQuestionReq {
  seq += 1;
  return {
    id: undefined,
    type: 'multiple_choice',
    stem: `${stem}-${seq}`,
    options: { A: '甲', B: '乙', C: '丙', D: '丁' },
    correctAnswer: ['A', 'B'],
    explanation: '解析略',
    module: 'verbal',
    subModule: '多选题',
    difficulty: 3,
    source: '清空答案测试',
    year: 2026,
    cognitiveLevel: 'understand',
    material: null,
    groupId: null,
    tags: []
  };
}

describe('延期判分清空答案', () => {
  it('清空旧答案后交卷按未作答处理，不按旧答案判分', () => {
    const ctx = getDb();
    const qid = mustSave(saveQuestion(ctx, multipleChoice('清空答案')));
    const session = startSession(ctx, {
      mode: 'paper',
      title: '延期判分清空',
      questionIds: [qid],
      gradingMode: 'deferred'
    });

    saveAnswer(ctx, {
      sessionId: session.sessionId,
      questionId: qid,
      userAnswer: ['A', 'B'],
      deferGrading: true,
      timeSpentSeconds: 10,
      markedUncertain: false,
      markedFavorite: false
    });

    const before = queryOne<{
      user_answer: string | null;
      is_correct: number | null;
      graded_at: number | null;
    }>(
      ctx.raw,
      'SELECT user_answer, is_correct, graded_at FROM answer_records WHERE session_id = ? AND question_id = ?',
      [session.sessionId, qid]
    );
    expect(before?.user_answer).toContain('A');
    expect(before?.is_correct).toBeNull();
    expect(before?.graded_at).toBeNull();

    // 用户取消全部选项：明确 clearAnswer，而不是传空数组让主进程猜意图。
    saveAnswer(ctx, {
      sessionId: session.sessionId,
      questionId: qid,
      userAnswer: [],
      clearAnswer: true,
      deferGrading: true,
      timeSpentSeconds: 12,
      markedUncertain: false,
      markedFavorite: false
    });

    const after = queryOne<{
      user_answer: string | null;
      is_correct: number | null;
      graded_at: number | null;
    }>(
      ctx.raw,
      'SELECT user_answer, is_correct, graded_at FROM answer_records WHERE session_id = ? AND question_id = ?',
      [session.sessionId, qid]
    );
    expect(after?.user_answer).toBeNull();
    expect(after?.is_correct).toBeNull();
    expect(after?.graded_at).toBeNull();

    const finished = finishSession(ctx, session.sessionId);
    expect(finished.answeredCount).toBe(0);
    expect(finished.correctCount).toBe(0);
    expect(finished.judgedCount).toBe(0);
  });
});

describe('暂停状态持久化', () => {
  it('pause/resume 写入数据库，重新 getSession 仍能恢复', () => {
    const ctx = getDb();
    const qid = mustSave(saveQuestion(ctx, multipleChoice('暂停持久化')));
    const session = startSession(ctx, {
      mode: 'paper',
      title: '暂停持久化',
      questionIds: [qid],
      gradingMode: 'deferred'
    });

    const paused = setSessionPaused(ctx, session.sessionId, true);
    expect(typeof paused.pausedAt).toBe('number');
    expect(paused.pausedAt).not.toBeNull();

    const loaded = getSession(ctx, session.sessionId);
    expect(typeof loaded?.session.pausedAt).toBe('number');

    const resumed = setSessionPaused(ctx, session.sessionId, false);
    expect(resumed.pausedAt).toBeNull();
    expect((resumed.pausedTotalMs ?? 0) >= 0).toBe(true);
  });
});