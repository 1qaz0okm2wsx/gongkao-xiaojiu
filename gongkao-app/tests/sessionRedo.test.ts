/**
 * tests/sessionRedo.test.ts — 删除练习会话后重算冗余字段（真实 SQLite）。
 *
 * answer_records.redo_count / last_redo_at 是「除本记录所在会话外的已作答会话数 / 最近作答时间」。
 * 会话删除会级联删掉这些记录，deleteSessions 必须在同一事务内把受影响题目的剩余记录重算，
 * 否则冗余字段会指向已不存在的会话。口径与 ATTEMPTED_SQL 一致：仅浏览未作答不计入。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SaveQuestionReq } from '@main/ipc/contract';

vi.mock('electron', () => ({}));

import { closeDb, getDb } from '@main/db/client';
import { queryOne } from '@main/db/sql';
import { deleteQuestions, saveQuestion } from '@main/services/questionService';
import { deleteSessions, saveAnswer, startSession } from '@main/services/sessionService';

let tmpDir: string;
let seq = 0;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-session-redo-test-'));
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

function choiceReq(module: SaveQuestionReq['module'], stem: string): SaveQuestionReq {
  seq += 1;
  return {
    id: undefined,
    type: 'single_choice',
    stem: `${stem}-${seq}`,
    options: { A: '甲', B: '乙', C: '丙', D: '丁' },
    correctAnswer: ['A'],
    explanation: '解析略',
    module,
    subModule: '重算测试',
    difficulty: 3,
    source: '会话删除重算测试',
    year: 2026,
    cognitiveLevel: 'understand',
    material: null,
    groupId: null,
    tags: []
  };
}

function answer(
  ctx: ReturnType<typeof getDb>,
  sessionId: string,
  questionId: string,
  userAnswer: string | null
): void {
  saveAnswer(ctx, {
    sessionId,
    questionId,
    userAnswer,
    timeSpentSeconds: 5,
    markedUncertain: false,
    markedFavorite: false
  });
}

interface RedoRow {
  redo_count: number;
  last_redo_at: number | null;
  answered_at: number;
}

function redoRow(
  ctx: ReturnType<typeof getDb>,
  sessionId: string,
  questionId: string
): RedoRow | undefined {
  return queryOne<RedoRow>(
    ctx.raw,
    'SELECT redo_count, last_redo_at, answered_at FROM answer_records WHERE session_id = ? AND question_id = ?',
    [sessionId, questionId]
  );
}

describe('删除会话后重算 redo_count / last_redo_at（真实 SQLite）', () => {
  it('删除最近一场后：剩余记录的二刷次数归零、最近二刷时间置空', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, choiceReq('verbal', '两场重算题')));

    const a = startSession(ctx, { mode: 'sequential', title: '重算A', questionIds: [q] });
    const b = startSession(ctx, { mode: 'sequential', title: '重算B', questionIds: [q] });
    answer(ctx, a.sessionId, q, 'A');
    answer(ctx, b.sessionId, q, 'B');
    // saveAnswer 只回写当前会话记录的冗余字段；在 A 再答一次（同会话 upsert）后，
    // A 的 redo_count 按真实数据回填为 1（另一场 B 已作答）。
    answer(ctx, a.sessionId, q, 'A');

    expect(redoRow(ctx, a.sessionId, q)?.redo_count).toBe(1);
    expect(redoRow(ctx, b.sessionId, q)?.redo_count).toBe(1);
    expect(redoRow(ctx, a.sessionId, q)?.last_redo_at).not.toBeNull();

    const deleted = deleteSessions(ctx, [b.sessionId]);
    expect(deleted.deleted).toBe(1);

    // B 的记录已级联删除；A 的记录不再有其他已作答会话
    expect(redoRow(ctx, b.sessionId, q)).toBeUndefined();
    const left = redoRow(ctx, a.sessionId, q);
    expect(left?.redo_count).toBe(0);
    expect(left?.last_redo_at).toBeNull();

    deleteSessions(ctx, [a.sessionId]);
    deleteQuestions(ctx, [q]);
  });

  it('三场会话删除中间一场：两端剩余记录互相计数为 1；删空后记录清空', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, choiceReq('judgment', '三场重算题')));

    const a = startSession(ctx, { mode: 'sequential', title: '三场A', questionIds: [q] });
    const b = startSession(ctx, { mode: 'sequential', title: '三场B', questionIds: [q] });
    const c = startSession(ctx, { mode: 'sequential', title: '三场C', questionIds: [q] });
    answer(ctx, a.sessionId, q, 'A');
    answer(ctx, b.sessionId, q, 'B');
    answer(ctx, c.sessionId, q, 'C');

    const aAnsweredAt = redoRow(ctx, a.sessionId, q)?.answered_at;
    const cAnsweredAt = redoRow(ctx, c.sessionId, q)?.answered_at;
    expect(aAnsweredAt).toBeTypeOf('number');
    expect(cAnsweredAt).toBeTypeOf('number');

    deleteSessions(ctx, [b.sessionId]);

    // 剩余 A / C 各自把对方算作一次「其他会话作答」
    const aLeft = redoRow(ctx, a.sessionId, q);
    const cLeft = redoRow(ctx, c.sessionId, q);
    expect(aLeft?.redo_count).toBe(1);
    expect(cLeft?.redo_count).toBe(1);
    // 最近二刷时间 = 对方会话的作答时间
    expect(aLeft?.last_redo_at).toBe(cAnsweredAt);
    expect(cLeft?.last_redo_at).toBe(aAnsweredAt);

    // 删除 A：C 的记录重算后归零（B 已被删、A 正在被删）
    deleteSessions(ctx, [a.sessionId]);
    expect(redoRow(ctx, c.sessionId, q)?.redo_count).toBe(0);
    expect(redoRow(ctx, c.sessionId, q)?.last_redo_at).toBeNull();

    // 删除 C：该题已无任何作答记录
    deleteSessions(ctx, [c.sessionId]);
    const remaining = queryOne<{ c: number }>(
      ctx.raw,
      'SELECT COUNT(*) AS c FROM answer_records WHERE question_id = ?',
      [q]
    );
    expect(remaining?.c).toBe(0);

    // 空数组是安全 no-op
    expect(deleteSessions(ctx, []).deleted).toBe(0);

    deleteQuestions(ctx, [q]);
  });

  it('仅浏览未作答的记录不计入二刷次数', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, choiceReq('quantitative', '浏览重算题')));

    const answered = startSession(ctx, { mode: 'sequential', title: '已答场', questionIds: [q] });
    answer(ctx, answered.sessionId, q, 'A');

    // B 场只浏览未作答：写入一条 is_correct=NULL、user_answer=NULL 的记录
    const browsed = startSession(ctx, { mode: 'sequential', title: '仅浏览场', questionIds: [q] });
    answer(ctx, browsed.sessionId, q, null);
    const browsedRow = queryOne<{ is_correct: number | null; user_answer: string | null }>(
      ctx.raw,
      'SELECT is_correct, user_answer FROM answer_records WHERE session_id = ? AND question_id = ?',
      [browsed.sessionId, q]
    );
    expect(browsedRow?.is_correct).toBeNull();
    expect(browsedRow?.user_answer).toBeNull();
    // 写入时按「其他会话」计算，B 记录了 1；但它自身不算已作答
    expect(redoRow(ctx, browsed.sessionId, q)?.redo_count).toBe(1);

    // 删除唯一一场真正作答的会话：B 的冗余字段必须归零（仅浏览不计）
    deleteSessions(ctx, [answered.sessionId]);
    const left = redoRow(ctx, browsed.sessionId, q);
    expect(left?.redo_count).toBe(0);
    expect(left?.last_redo_at).toBeNull();

    deleteSessions(ctx, [browsed.sessionId]);
    deleteQuestions(ctx, [q]);
  });
});