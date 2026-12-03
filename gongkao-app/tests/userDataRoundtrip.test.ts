/**
 * tests/userDataRoundtrip.test.ts — 方案 A 的 JSON 真源往返测试（真实 SQLite）。
 *
 * 写入 SQLite → exportAllUserData → 删除缓存库 → importAllUserData → 逐项对比。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SaveQuestionReq } from '@main/ipc/contract';

vi.mock('electron', () => ({}));

import { closeDb, getDb } from '@main/db/client';
import { saveQuestion } from '@main/services/questionService';
import { finishSession, saveAnswer, startSession, wrongQuestionPool } from '@main/services/sessionService';
import { saveNote } from '@main/services/notesService';
import { setWrongBookOverride } from '@main/services/wrongBookService';
import {
  exportAllUserData,
  importAllUserData,
  verifyUserDataExport
} from '@main/services/userDataService';

let tmpDir = '';
let dbPath = '';

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-userdata-test-'));
  dbPath = path.join(tmpDir, 'cache.db');
  process.env['GONGKAO_DB_PATH'] = dbPath;
  process.env['GONGKAO_PERSONAL_DATA_DIR'] = path.join(tmpDir, 'personal');
});

afterAll(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  delete process.env['GONGKAO_PERSONAL_DATA_DIR'];
  rmSync(tmpDir, { recursive: true, force: true });
});

function choiceReq(stem: string): SaveQuestionReq {
  return {
    id: undefined,
    stem,
    type: 'single_choice',
    options: { A: '甲', B: '乙', C: '丙', D: '丁' },
    correctAnswer: ['A'],
    explanation: '解析',
    module: 'quantitative',
    subModule: '数量关系',
    difficulty: 3,
    source: '往返测试',
    year: 2026,
    cognitiveLevel: 'understand',
    material: null,
    groupId: null,
    tags: []
  };
}

describe('user-data JSON 真源往返', () => {
  it('导出后删除 SQLite，再从 JSON 重建会话/作答/笔记/收藏/错题', () => {
    const ctx = getDb();
    const saved = saveQuestion(ctx, choiceReq('往返测试题'));
    if (saved === 'duplicate') throw new Error('测试题意外重复');
    const qid = saved.id;

    const session = startSession(ctx, {
      mode: 'paper',
      title: '往返真题卷',
      questionIds: [qid],
      gradingMode: 'deferred'
    });
    saveAnswer(ctx, {
      sessionId: session.sessionId,
      questionId: qid,
      userAnswer: 'B',
      timeSpentSeconds: 12,
      markedUncertain: false,
      markedFavorite: true,
      favoriteChanged: true,
      deferGrading: true
    });
    // 延期判分：未交卷前不能进错题
    expect(wrongQuestionPool(ctx, 100)).not.toContain(qid);
    finishSession(ctx, session.sessionId, 0);
    expect(wrongQuestionPool(ctx, 100)).toContain(qid);

    saveNote(ctx, {
      targetType: 'question',
      targetId: qid,
      title: '错题笔记',
      contentMarkdown: '这题选 B 错了',
      contentJson: undefined
    });
    // 错题训练里选择「保留」的逐题覆盖也必须进入 JSON。
    setWrongBookOverride(ctx, qid, 'kept');

    const exported = exportAllUserData(ctx);
    expect(exported.counts['sessions']).toBe(1);
    expect(exported.counts['answers']).toBe(1);
    expect(exported.counts['notes']).toBe(1);
    expect(verifyUserDataExport().ok).toBe(true);

    closeDb();
    rmSync(dbPath, { force: true });

    const fresh = getDb();
    const imported = importAllUserData(fresh);
    expect(imported.sessions).toBe(1);
    expect(imported.answers).toBe(1);
    expect(imported.notes).toBe(1);

    const sessionRow = fresh.raw
      .prepare('SELECT grading_mode AS gradingMode, finished_at AS finishedAt FROM practice_sessions')
      .get() as { gradingMode: string; finishedAt: number | null };
    expect(sessionRow.gradingMode).toBe('deferred');
    expect(sessionRow.finishedAt).not.toBeNull();

    const answer = fresh.raw
      .prepare('SELECT is_correct AS isCorrect, graded_at AS gradedAt, marked_favorite AS favorite FROM answer_records')
      .get() as { isCorrect: number | null; gradedAt: number | null; favorite: number };
    expect(answer.isCorrect).toBe(0);
    expect(answer.gradedAt).not.toBeNull();
    expect(answer.favorite).toBe(1);
    expect(wrongQuestionPool(fresh, 100)).toContain(qid);

    const note = fresh.raw.prepare('SELECT content_markdown AS content FROM notes').get() as {
      content: string;
    };
    expect(note.content).toContain('选 B 错了');
    const flag = fresh.raw
      .prepare('SELECT marked_favorite AS favorite FROM question_latest_flags WHERE question_id = ?')
      .get(qid) as { favorite: number } | undefined;
    expect(flag?.favorite).toBe(1);
    const override = fresh.raw
      .prepare('SELECT state FROM wrong_book_overrides WHERE question_id = ?')
      .get(qid) as { state: string } | undefined;
    expect(override?.state).toBe('kept');
  });
});
