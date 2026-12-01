/**
 * tests/subjectiveScore.test.ts — 申论主观作答不计入得分分布/试卷最高分。
 *
 * 主观题 is_correct 恒为 NULL；若用 answered_count 作分母，纯主观场次会以 0 分进入
 * 历史得分分布，并把「答错」统计污染。得分分母必须是有客观判分的题数。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SaveQuestionReq } from '@main/ipc/contract';

vi.mock('electron', () => ({}));

import { closeDb, getDb } from '@main/db/client';
import { saveQuestion } from '@main/services/questionService';
import { finishSession, saveAnswer, startSession } from '@main/services/sessionService';
import { scoreDistribution } from '@main/services/analytics';

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-subjective-score-'));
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
    type: 'single_choice',
    stem,
    options: { A: '甲', B: '乙' },
    correctAnswer: ['A'],
    explanation: '',
    module: 'verbal',
    subModule: '主旨概括',
    difficulty: 2,
    source: '',
    year: 2026,
    cognitiveLevel: null,
    material: null,
    groupId: null,
    tags: []
  };
}

describe('主观题得分口径', () => {
  it('纯主观场次不进入得分分布；客观场次按 judged 计算', () => {
    const ctx = getDb();
    const essay = mustSave(
      saveQuestion(ctx, {
        ...choiceReq('请概括材料中的问题'),
        type: 'essay',
        options: null,
        correctAnswer: '参考要点'
      })
    );
    const subjective = startSession(ctx, {
      mode: 'paper',
      title: '纯主观场',
      questionIds: [essay]
    });
    saveAnswer(ctx, {
      sessionId: subjective.sessionId,
      questionId: essay,
      userAnswer: '一是资金不足；二是人才流失。',
      timeSpentSeconds: 60,
      markedUncertain: false,
      markedFavorite: false
    });
    finishSession(ctx, subjective.sessionId);

    const subjectiveDist = scoreDistribution(ctx, subjective.sessionId);
    expect(subjectiveDist.total).toBe(0);
    expect(subjectiveDist.current).toBeNull();

    const choice = mustSave(saveQuestion(ctx, choiceReq('客观题')));
    const objective = startSession(ctx, {
      mode: 'paper',
      title: '客观场',
      questionIds: [choice]
    });
    saveAnswer(ctx, {
      sessionId: objective.sessionId,
      questionId: choice,
      userAnswer: 'A',
      timeSpentSeconds: 20,
      markedUncertain: false,
      markedFavorite: false
    });
    finishSession(ctx, objective.sessionId);

    const dist = scoreDistribution(ctx, objective.sessionId);
    expect(dist.total).toBe(1);
    expect(dist.current).toBe(100);
    expect(dist.best).toBe(100);
  });
});
