/**
 * tests/userDataSafety.test.ts — 方案 A 的失败保护回归：
 * - 空数据库绝不允许覆盖已有的 user-data；
 * - manifest 损坏/导入失败时启动检查返回 failed；
 * - 导出采用 staging + backup，旧会话不会被空库删除；
 * - 64KiB 分片不会切断 emoji 代理对；
 * - manifest 路径越界被拒绝。
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));

import { closeDb, getDb } from '@main/db/client';
import { saveQuestion } from '@main/services/questionService';
import { startSession, saveAnswer } from '@main/services/sessionService';
import { saveNote } from '@main/services/notesService';
import {
  ensureUserDataReady,
  exportAllUserData,
  verifyUserDataCounts,
  verifyUserDataExport
} from '@main/services/userDataService';
import type { SaveQuestionReq } from '@main/ipc/contract';

let tmpDir = '';
let dbPath = '';
let personalDir = '';
const userDataDir = (): string => path.join(personalDir, 'user-data');

function sessionEntries(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) =>
      entry.isFile()
        ? entry.name.endsWith('.json') && entry.name !== 'index.json'
        : entry.isDirectory() && existsSync(path.join(dir, entry.name, 'session.json'))
    )
    .map((entry) => entry.name)
    .sort();
}

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-userdata-safety-'));
  dbPath = path.join(tmpDir, 'cache.db');
  personalDir = path.join(tmpDir, 'personal');
  process.env['GONGKAO_DB_PATH'] = dbPath;
  process.env['GONGKAO_PERSONAL_DATA_DIR'] = personalDir;
});

afterAll(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  delete process.env['GONGKAO_PERSONAL_DATA_DIR'];
  rmSync(tmpDir, { recursive: true, force: true });
});

function makeQuestion(ctx: ReturnType<typeof getDb>, stem: string): string {
  const req: SaveQuestionReq = {
    id: undefined,
    stem,
    type: 'single_choice',
    options: { A: '甲', B: '乙', C: '丙', D: '丁' },
    correctAnswer: ['A'],
    explanation: '解析',
    module: 'quantitative',
    subModule: '数量关系',
    difficulty: 3,
    source: '安全测试',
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

describe('user-data 失败保护', () => {
  it('空数据库 + 已有 user-data 时拒绝导出，且不删除旧会话', () => {
    const ctx = getDb();
    const qid = makeQuestion(ctx, '空库保护题');
    const session = startSession(ctx, {
      mode: 'paper',
      title: '保护测试卷',
      questionIds: [qid],
      gradingMode: 'deferred'
    });
    saveAnswer(ctx, {
      sessionId: session.sessionId,
      questionId: qid,
      userAnswer: 'B',
      timeSpentSeconds: 1,
      markedUncertain: false,
      markedFavorite: false
    });
    const exported = exportAllUserData(ctx);
    expect(exported.backupPath === null || existsSync(exported.backupPath)).toBe(true);
    expect(verifyUserDataCounts(ctx).ok).toBe(true);

    const sessionsDir = path.join(userDataDir(), 'sessions');
    const before = sessionEntries(sessionsDir);
    expect(before.length).toBe(1);

    closeDb();
    rmSync(dbPath, { force: true });
    const empty = getDb();
    expect(() => exportAllUserData(empty)).toThrow(/拒绝导出/);
    const after = sessionEntries(sessionsDir);
    expect(after).toEqual(before);
    expect(verifyUserDataExport().ok).toBe(true);
  });

  it('manifest 损坏时启动检查返回 failed，且不会用空库覆盖', () => {
    closeDb();
    rmSync(dbPath, { force: true });
    writeFileSync(
      path.join(userDataDir(), 'manifest.json'),
      JSON.stringify({ format: 'broken', formatVersion: 999 }),
      'utf8'
    );
    const empty = getDb();
    const ready = ensureUserDataReady(empty);
    expect(ready.action).toBe('failed');
    const sessionsDir = path.join(userDataDir(), 'sessions');
    const before = sessionEntries(sessionsDir);
    expect(before.length).toBeGreaterThan(0);
    expect(() => exportAllUserData(empty)).toThrow();
    const after = sessionEntries(sessionsDir);
    expect(after).toEqual(before);
  });

  it('写文件按 UTF-8 字节分片，不切断 emoji 代理对', () => {
    const ctx = getDb();
    const qid = makeQuestion(ctx, '代理对测试题');
    const session = startSession(ctx, {
      mode: 'paper',
      title: '代理对测试卷',
      questionIds: [qid],
      gradingMode: 'deferred'
    });
    saveAnswer(ctx, {
      sessionId: session.sessionId,
      questionId: qid,
      userAnswer: 'A',
      timeSpentSeconds: 1,
      markedUncertain: false,
      markedFavorite: false
    });
    const content = `${'a'.repeat(65535)}😀`;
    saveNote(ctx, {
      targetType: 'question',
      targetId: qid,
      title: '代理对笔记',
      contentMarkdown: content,
      contentJson: undefined
    });
    exportAllUserData(ctx);
    const notes = JSON.parse(readFileSync(path.join(userDataDir(), 'notes', 'question.json'), 'utf8')) as {
      notes: Array<{ content: string }>;
    };
    expect(notes.notes.some((note) => note.content === content)).toBe(true);
    expect(notes.notes.some((note) => note.content.includes('😀'))).toBe(true);
  });

  it('manifest.files 路径越界时校验失败', () => {
    const manifestPath = path.join(userDataDir(), 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      files: Record<string, unknown>;
    };
    manifest.files['../escape.json'] = { sha256: 'x', bytes: 1, count: 1 };
    writeFileSync(manifestPath, JSON.stringify(manifest), 'utf8');
    expect(verifyUserDataExport().ok).toBe(false);
  });
});
