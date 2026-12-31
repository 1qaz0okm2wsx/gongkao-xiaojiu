/**
 * tests/p2Batch3.test.ts — P2 批次 3 回归：专题练习候选池 SQL 下推（P2-33/34/35）、
 * 数据库恢复版本号下限校验（P2-71）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SaveQuestionReq } from '@main/ipc/contract';

vi.mock('electron', () => ({}));

import { closeDb, getDb, openSqlite, type DbContext } from '@main/db/client';
import { saveQuestion } from '@main/services/questionService';
import { finishSession, saveAnswer, startSession } from '@main/services/sessionService';
import { generateDrill } from '@main/services/drillService';
import { validateBackupFile } from '@main/services/dbRestore';

let tmpDir = '';

beforeEach(() => {
  closeDb();
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-p2b3-'));
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'cache.db');
});

afterEach(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  rmSync(tmpDir, { recursive: true, force: true });
});

function makeQuestion(
  ctx: DbContext,
  stem: string,
  module: 'verbal' | 'quantitative' = 'verbal'
): string {
  const req: SaveQuestionReq = {
    id: undefined,
    stem,
    type: 'single_choice',
    options: { A: '甲', B: '乙', C: '丙', D: '丁' },
    correctAnswer: ['A'],
    explanation: '解析',
    module,
    subModule: module === 'verbal' ? '片段阅读' : '数学运算',
    difficulty: 3,
    source: '专题池测试',
    year: 2026,
    cognitiveLevel: 'understand',
    material: null,
    groupId: null,
    tags: []
  };
  const saved = saveQuestion(ctx, req);
  if (saved === 'duplicate') throw new Error('测试题意外重复');
  return saved.id;
}

function answerOnce(ctx: DbContext, questionId: string, userAnswer: string): void {
  const session = startSession(ctx, {
    mode: 'special_drill',
    title: '判分会话',
    questionIds: [questionId],
    gradingMode: 'immediate'
  });
  saveAnswer(ctx, {
    sessionId: session.sessionId,
    questionId,
    userAnswer,
    timeSpentSeconds: 5,
    markedUncertain: false,
    markedFavorite: false
  });
  finishSession(ctx, session.sessionId);
}

describe('P2-33/34 专题练习候选池 SQL 过滤', () => {
  it('排除试卷题、按最近作答过滤仅错题/仅未做，并在空池时回退全部题池', () => {
    const ctx = getDb();
    const qPaper = makeQuestion(ctx, '试卷关联题');
    const qWrong = makeQuestion(ctx, '做错的题');
    const qCorrect = makeQuestion(ctx, '做对的题');
    const qUndone = makeQuestion(ctx, '未做的题');
    const qQuant = makeQuestion(ctx, '数量未做题', 'quantitative');

    const now = Date.now();
    ctx.raw
      .prepare(
        `INSERT INTO papers (id, source, year, region, exam_type, variant, difficulty, question_count,
           image_question_count, chapters, created_at, updated_at)
         VALUES ('paper-drill', '专题池试卷', 2026, '国考', '国考', '', 3, 1, 0, NULL, ?, ?)`
      )
      .run(now, now);
    ctx.raw
      .prepare(
        `INSERT INTO paper_questions (paper_id, question_id, section_index, question_number) VALUES ('paper-drill', ?, 0, 1)`
      )
      .run(qPaper);

    answerOnce(ctx, qWrong, 'B');
    answerOnce(ctx, qCorrect, 'A');
    answerOnce(ctx, qQuant, 'A');

    // 全部范围：只排除试卷关联题
    const all = generateDrill(ctx, { targetModule: 'verbal', count: 10, useAi: false }, { persist: false });
    expect(all.drill.questionIds).not.toContain(qPaper);
    expect(new Set(all.drill.questionIds)).toEqual(new Set([qWrong, qCorrect, qUndone]));

    // 仅错题：只有 qWrong（qPaper 即使未做也被排除）
    const wrong = generateDrill(
      ctx,
      { targetModule: 'verbal', count: 10, useAi: false, answerScope: 'wrong' },
      { persist: false }
    );
    expect(wrong.drill.questionIds).toEqual([qWrong]);

    // 仅未做：qUndone 未作答；qWrong/qCorrect 有作答记录
    const undone = generateDrill(
      ctx,
      { targetModule: 'verbal', count: 10, useAi: false, answerScope: 'undone' },
      { persist: false }
    );
    expect(undone.drill.questionIds).toEqual([qUndone]);

    // 数量模块只有一道做对的题：仅错题 → 空池回退全部题池并给出 warning
    const fallbackWrong = generateDrill(
      ctx,
      { targetModule: 'quantitative', count: 10, useAi: false, answerScope: 'wrong' },
      { persist: false }
    );
    expect(fallbackWrong.drill.questionIds).toEqual([qQuant]);
    expect(fallbackWrong.warnings.some((w) => w.includes('没有做错的题'))).toBe(true);

    // 数量模块没有未做题（唯一题已做）→ 仅未做回退并给出 warning
    const fallbackUndone = generateDrill(
      ctx,
      { targetModule: 'quantitative', count: 10, useAi: false, answerScope: 'undone' },
      { persist: false }
    );
    expect(fallbackUndone.drill.questionIds).toEqual([qQuant]);
    expect(fallbackUndone.warnings.some((w) => w.includes('没有未做过的题'))).toBe(true);
  });
});

describe('P2-71 dbRestore 版本号下限校验', () => {
  it('user_version 为负数的备份被拒绝（明确报版本号非法）', () => {
    const file = path.join(tmpDir, 'negative-version.db');
    const raw = openSqlite(file);
    try {
      raw.pragma('user_version = -1', { simple: true });
    } finally {
      raw.close();
    }
    expect(() => validateBackupFile(file)).toThrow(/版本号非法/);
  });
});
