/**
 * tests/userDataIncremental.test.ts — user-data 增量导出 / 会话目录格式。
 *
 * 重点：
 * - 一场会话导出为 sessions/<id>/session.json + questions-*.json + answers-*.json；
 * - 只重写被标记的场次，不重写其他场次；
 * - 删除场次后对应目录被移除，manifest 仍可通过校验。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SaveQuestionReq } from '@main/ipc/contract';

vi.mock('electron', () => ({}));

import { closeDb, getDb } from '@main/db/client';
import { saveQuestion } from '@main/services/questionService';
import { deleteSessions, saveAnswer, startSession } from '@main/services/sessionService';
import { setWrongBookOverride } from '@main/services/wrongBookService';
import {
  exportAllUserData,
  flushScheduledUserDataExport,
  getManifestCounts,
  markUserDataDirty,
  verifyUserDataCounts,
  verifyUserDataExport
} from '@main/services/userDataService';

let tmpDir = '';
let dbPath = '';

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-userdata-incremental-'));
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
    source: '增量测试',
    year: 2026,
    cognitiveLevel: 'understand',
    material: null,
    groupId: null,
    tags: []
  };
}

function hashFile(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function sessionDir(root: string, id: string): string {
  return path.join(root, 'sessions', id);
}

describe('user-data 增量导出', () => {
  it('只重写变更场次，并使用 session 目录格式', () => {
    const ctx = getDb();
    const q1 = saveQuestion(ctx, choiceReq('增量测试题一'));
    const q2 = saveQuestion(ctx, choiceReq('增量测试题二'));
    if (q1 === 'duplicate' || q2 === 'duplicate') throw new Error('测试题意外重复');

    const s1 = startSession(ctx, { mode: 'paper', title: '增量场一', questionIds: [q1.id] });
    const s2 = startSession(ctx, { mode: 'paper', title: '增量场二', questionIds: [q2.id] });
    const root = path.join(tmpDir, 'personal', 'user-data');
    const full = exportAllUserData(ctx);
    expect(full.counts.sessions).toBe(2);

    const dir1 = sessionDir(root, s1.sessionId);
    const dir2 = sessionDir(root, s2.sessionId);
    expect(existsSync(path.join(dir1, 'session.json'))).toBe(true);
    expect(existsSync(path.join(dir1, 'questions.json'))).toBe(true);
    expect(existsSync(path.join(dir1, 'answers.json'))).toBe(true);
    expect(existsSync(path.join(root, 'sessions', `${s1.sessionId}.json`))).toBe(false);

    const questions2 = path.join(dir2, 'questions.json');
    const before2 = hashFile(questions2);

    saveAnswer(ctx, {
      sessionId: s1.sessionId,
      questionId: q1.id,
      userAnswer: 'A',
      timeSpentSeconds: 3,
      markedUncertain: false,
      markedFavorite: false
    });
    markUserDataDirty({ sessions: [s1.sessionId] });
    flushScheduledUserDataExport(ctx);

    expect(hashFile(questions2)).toBe(before2);
    expect(hashFile(path.join(dir1, 'answers.json'))).not.toBe('');
    expect(verifyUserDataExport().ok).toBe(true);
    expect(verifyUserDataCounts(ctx).ok).toBe(true);

    // 关闭前计数校验必须包含错题覆盖表；漏掉它时即使 JSON 丢了覆盖状态也会「校验通过」。
    setWrongBookOverride(ctx, q1.id, 'kept');
    markUserDataDirty({ collections: ['wrong-book-overrides'] });
    flushScheduledUserDataExport(ctx);
    expect(verifyUserDataCounts(ctx).ok).toBe(true);
    expect(getManifestCounts().wrongOverrides).toBe(1);

    deleteSessions(ctx, [s2.sessionId]);
    markUserDataDirty({ deletedSessions: [s2.sessionId] });
    flushScheduledUserDataExport(ctx);
    expect(existsSync(dir2)).toBe(false);
    expect(verifyUserDataExport().ok).toBe(true);
    expect(verifyUserDataCounts(ctx).ok).toBe(true);
  });
});