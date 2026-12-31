/**
 * tests/userDataConflict.test.ts — S-6 个人数据「恢复/重建后冲突待确认」真实测试。
 *
 * 覆盖（全部真实 SQLite + 真实 user-data 文件，不 mock 业务逻辑）：
 * 1) 恢复后 user-data 比库新：防抖增量导出 / 全量导出 / 关闭 flush 全部被拒，JSON 不被改写；
 * 2) 恢复的库行数 ≥ manifest（旧守卫不触发）仍阻止导出；
 * 3) 恢复后重启：ensureUserDataReady 返回 conflict，不自动用 JSON 覆盖恢复库；
 * 4) 崩溃窗口兜底：无标记但 rev ≠ manifest.updatedAt → 落盘冲突并阻止导出；
 * 5) 用桌面 JSON 覆盖当前库（json-wins）：恢复库独有场次被清除，冲突解除，导出恢复；
 * 6) 用恢复的库覆盖桌面 JSON（db-wins）：manifest 计数对齐恢复库，冲突解除；
 * 7) handler：conflictStatus + resolveConflict(choice=json) 正常；
 * 8) handler：choice=db 时 manifest 更多必须显式确认，确认后成功；
 * 9) 内容包隔离重建后进入冲突，json-wins 后个人数据恢复且计数对账通过。
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import type { SaveQuestionReq } from '@main/ipc/contract';

const { appPathRef } = vi.hoisted(() => ({ appPathRef: { value: '' } }));

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => appPathRef.value,
    getPath: () => ''
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() }
}));

import { closeDb, getDb, type DbContext } from '@main/db/client';
import { saveQuestion } from '@main/services/questionService';
import { startSession, saveAnswer } from '@main/services/sessionService';
import { saveNote } from '@main/services/notesService';
import { restoreDatabaseFromFile } from '@main/services/dbRestore';
import { importOrRecoverFromPackDirectory } from '@main/services/contentPackService';
import { readUserDataConflict } from '@main/services/userDataConflict';
import {
  ensureUserDataReady,
  exportAllUserData,
  flushScheduledUserDataExport,
  markUserDataDirty,
  resetUserDataRuntimeState,
  resolveUserDataConflictWithDb,
  resolveUserDataConflictWithJson,
  scheduleUserDataExport,
  UserDataConflictError,
  verifyUserDataCounts,
  verifyUserDataExport
} from '@main/services/userDataService';
import { settingsHandlers } from '@main/ipc/handlers/settingsHandlers';

const STARTER_DIR = path.join(process.cwd(), 'tests', 'fixtures', 'starter');

let tmpDir: string;
let personalDir: string;
let dbPath: string;

const userDataDir = (): string => path.join(personalDir, 'user-data');
const event = {} as IpcMainInvokeEvent;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-conflict-'));
  personalDir = path.join(tmpDir, 'personal');
  dbPath = path.join(tmpDir, 'cache.db');
  appPathRef.value = process.cwd();
  closeDb();
  resetUserDataRuntimeState();
  process.env['GONGKAO_DB_PATH'] = dbPath;
  process.env['GONGKAO_PERSONAL_DATA_DIR'] = personalDir;
});

afterEach(() => {
  resetUserDataRuntimeState();
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  delete process.env['GONGKAO_PERSONAL_DATA_DIR'];
  rmSync(tmpDir, { recursive: true, force: true });
});

function makeQuestion(ctx: DbContext, stem: string): string {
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
    source: '冲突测试',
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

function addSession(ctx: DbContext, questionId: string, title: string): string {
  const session = startSession(ctx, {
    mode: 'paper',
    title,
    questionIds: [questionId],
    gradingMode: 'deferred'
  });
  saveAnswer(ctx, {
    sessionId: session.sessionId,
    questionId,
    userAnswer: 'B',
    timeSpentSeconds: 1,
    markedUncertain: false,
    markedFavorite: false
  });
  return session.sessionId;
}

function addNote(ctx: DbContext, questionId: string, title: string): void {
  saveNote(ctx, {
    targetType: 'question',
    targetId: questionId,
    title,
    contentMarkdown: `${title} 正文`,
    contentJson: undefined
  });
}

function titlesOf(ctx: DbContext): string[] {
  return (
    ctx.raw.prepare('SELECT title FROM practice_sessions').all() as Array<{ title: string }>
  ).map((row) => row.title);
}

function jsonSnapshot(): { manifest: string; sessions: string[] } {
  const root = userDataDir();
  return {
    manifest: readFileSync(path.join(root, 'manifest.json'), 'utf8'),
    sessions: readdirSync(path.join(root, 'sessions')).sort()
  };
}

function readManifestJson(): { counts: Record<string, number>; updatedAt: number } {
  return JSON.parse(readFileSync(path.join(userDataDir(), 'manifest.json'), 'utf8')) as {
    counts: Record<string, number>;
    updatedAt: number;
  };
}

/** 构造：备份里 1 场/1 笔记，之后的 JSON 有 2 场/2 笔记（JSON 比备份新）。 */
async function prepareRestoredWithNewerJson(): Promise<{ ctx: DbContext; backupPath: string }> {
  const ctx = getDb();
  const qid = makeQuestion(ctx, '冲突测试题');
  addSession(ctx, qid, '备份里的场次');
  addNote(ctx, qid, '备份里的笔记');
  exportAllUserData(ctx);

  const backupPath = path.join(tmpDir, 'backup.db');
  await ctx.raw.backup(backupPath);

  addSession(ctx, qid, '备份后的新场次');
  addNote(ctx, qid, '备份后的新笔记');
  exportAllUserData(ctx);
  return { ctx, backupPath };
}

describe('S-6 恢复后的冲突待确认状态', () => {
  it('防抖增量导出 / 全量导出 / 关闭 flush 全部被拒，user-data JSON 原封不动', async () => {
    const { ctx, backupPath } = await prepareRestoredWithNewerJson();
    expect(restoreDatabaseFromFile(ctx, backupPath).restored).toBe(true);
    const reopened = getDb();

    expect(readUserDataConflict(reopened)?.reason).toBe('db-restore');
    expect(
      reopened.raw.prepare("SELECT value FROM data_meta WHERE key = 'userdata.rev'").get()
    ).toBeUndefined();

    const before = jsonSnapshot();
    expect(() => exportAllUserData(reopened)).toThrow(UserDataConflictError);
    expect(() => flushScheduledUserDataExport(reopened)).toThrow(UserDataConflictError);
    markUserDataDirty({ collections: ['settings'] });
    expect(() => flushScheduledUserDataExport(reopened)).toThrow(UserDataConflictError);
    expect(verifyUserDataCounts(reopened).ok).toBe(false);

    // 后台防抖导出（增量路径）同样被拒：定时器内 catch 后 console.warn，不写任何 JSON
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    scheduleUserDataExport(reopened, 5);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();

    expect(jsonSnapshot()).toEqual(before);
    expect(verifyUserDataExport().ok).toBe(true);
  });

  it('恢复的库行数 ≥ manifest（旧守卫不触发）仍然阻止自动导出', async () => {
    const ctx = getDb();
    const qid = makeQuestion(ctx, '行数相等题');
    addSession(ctx, qid, '唯一场次');
    addNote(ctx, qid, '唯一笔记');
    exportAllUserData(ctx);
    const backupPath = path.join(tmpDir, 'backup.db');
    await ctx.raw.backup(backupPath);

    expect(restoreDatabaseFromFile(ctx, backupPath).restored).toBe(true);
    const reopened = getDb();
    expect(readUserDataConflict(reopened)).not.toBeNull();
    // 旧实现此时 manifestHasMore=false，会放行全量导出；现在必须抛冲突错误
    expect(() => exportAllUserData(reopened)).toThrow(UserDataConflictError);
    expect(ensureUserDataReady(reopened).action).toBe('conflict');
  });

  it('恢复后重启：ensureUserDataReady 返回 conflict，不自动导入 JSON 覆盖恢复库', async () => {
    const { ctx, backupPath } = await prepareRestoredWithNewerJson();
    restoreDatabaseFromFile(ctx, backupPath);
    const before = jsonSnapshot();

    closeDb();
    const restarted = getDb();
    const ready = ensureUserDataReady(restarted);
    expect(ready.action).toBe('conflict');
    // 数据库仍是备份内容（1 场），没有被 JSON 的 2 场覆盖
    expect(titlesOf(restarted)).toEqual(['备份里的场次']);
    expect(jsonSnapshot()).toEqual(before);
  });

  it('崩溃窗口兜底：无冲突标记但 rev ≠ manifest.updatedAt → 落盘冲突并阻止导出', () => {
    const ctx = getDb();
    const qid = makeQuestion(ctx, '版本不一致题');
    addSession(ctx, qid, '版本测试场次');
    exportAllUserData(ctx);
    expect(ensureUserDataReady(ctx).action).toBe('none');

    ctx.raw.prepare("UPDATE data_meta SET value = '1' WHERE key = 'userdata.rev'").run();
    const ready = ensureUserDataReady(ctx);
    expect(ready.action).toBe('conflict');
    expect(readUserDataConflict(ctx)?.reason).toBe('revision-mismatch');
    expect(() => exportAllUserData(ctx)).toThrow(UserDataConflictError);
  });

  it('用桌面 JSON 覆盖当前库：恢复库独有场次被清除，冲突解除后导出恢复正常', async () => {
    const ctx = getDb();
    const qid = makeQuestion(ctx, 'JSON 胜出题');
    const sessionA = addSession(ctx, qid, '备份里的场次');
    exportAllUserData(ctx);
    const backupPath = path.join(tmpDir, 'backup.db');
    await ctx.raw.backup(backupPath);

    // 让桌面 JSON 只包含新场次 B（与备份里的 A 完全不同）
    ctx.raw.prepare('DELETE FROM practice_sessions WHERE id = ?').run(sessionA);
    addSession(ctx, qid, 'JSON 里的场次');
    exportAllUserData(ctx);

    expect(restoreDatabaseFromFile(ctx, backupPath).restored).toBe(true);
    const reopened = getDb();
    expect(titlesOf(reopened)).toEqual(['备份里的场次']);
    expect(readUserDataConflict(reopened)).not.toBeNull();

    const report = resolveUserDataConflictWithJson(reopened);
    expect(report.sessions).toBe(1);
    expect(titlesOf(reopened)).toEqual(['JSON 里的场次']);
    expect(readUserDataConflict(reopened)).toBeNull();
    expect(verifyUserDataExport().ok).toBe(true);
    expect(verifyUserDataCounts(reopened).ok).toBe(true);

    markUserDataDirty({ collections: ['settings'] });
    expect(() => flushScheduledUserDataExport(reopened)).not.toThrow();
  });

  it('用恢复的库覆盖桌面 JSON：manifest 对齐恢复库计数，冲突解除', async () => {
    const { ctx, backupPath } = await prepareRestoredWithNewerJson();
    restoreDatabaseFromFile(ctx, backupPath);
    const reopened = getDb();

    const report = resolveUserDataConflictWithDb(reopened, { allowEmpty: false });
    expect(report.counts['sessions']).toBe(1);
    expect(readManifestJson().counts['sessions']).toBe(1);
    expect(readUserDataConflict(reopened)).toBeNull();
    expect(verifyUserDataExport().ok).toBe(true);
    expect(verifyUserDataCounts(reopened).ok).toBe(true);
  });
});

describe('S-6 IPC handler', () => {
  it('conflictStatus 返回两边计数；resolveConflict(choice=json) 恢复 JSON 并清理安全副本', async () => {
    const { ctx, backupPath } = await prepareRestoredWithNewerJson();
    restoreDatabaseFromFile(ctx, backupPath);

    const statusHandler = settingsHandlers['userdata:conflictStatus'];
    const resolveHandler = settingsHandlers['userdata:resolveConflict'];
    expect(statusHandler).toBeDefined();
    expect(resolveHandler).toBeDefined();
    if (statusHandler === undefined || resolveHandler === undefined) return;

    const status = await statusHandler({}, event);
    expect(status.conflict?.reason).toBe('db-restore');
    expect(status.dbCounts.sessions).toBe(1);
    expect(status.manifestCounts['sessions']).toBe(2);
    expect(status.userDataRoot).toBe(userDataDir());

    const result = await resolveHandler({ choice: 'json' }, event);
    expect(result.ok).toBe(true);
    expect(result.imported?.sessions).toBe(2);

    const reopened = getDb();
    expect(readUserDataConflict(reopened)).toBeNull();
    expect(titlesOf(reopened).sort()).toEqual(['备份后的新场次', '备份里的场次'].sort());
    expect(readdirSync(tmpDir).filter((name) => name.includes('.before-restore-'))).toEqual([]);
  });

  it('resolveConflict(choice=db)：manifest 记录更多时必须显式确认，确认后成功', async () => {
    const { ctx, backupPath } = await prepareRestoredWithNewerJson();
    restoreDatabaseFromFile(ctx, backupPath);

    const resolveHandler = settingsHandlers['userdata:resolveConflict'];
    expect(resolveHandler).toBeDefined();
    if (resolveHandler === undefined) return;

    // handler 本体是同步函数：直接调用时抛同步错误（真实 IPC 经 register 包装成 rejection）
    expect(() => resolveHandler({ choice: 'db' }, event)).toThrow(/明确确认/);
    expect(readUserDataConflict(getDb())).not.toBeNull();
    const before = jsonSnapshot();

    const result = await resolveHandler({ choice: 'db', confirmOverwriteUserData: true }, event);
    expect(result.ok).toBe(true);
    expect(result.exported?.counts['sessions']).toBe(1);
    expect(readUserDataConflict(getDb())).toBeNull();
    expect(jsonSnapshot().manifest).not.toBe(before.manifest);
    expect(readManifestJson().counts['sessions']).toBe(1);
    expect(verifyUserDataExport().ok).toBe(true);
    expect(verifyUserDataCounts(getDb()).ok).toBe(true);
  });
});

describe('S-6 内容包隔离重建', () => {
  it('重建后进入冲突：自动导出被拒；用 JSON 覆盖后个人数据恢复且计数对账通过', async () => {
    const ctx = getDb();
    const qid = makeQuestion(ctx, '重建前手工题');
    addSession(ctx, qid, '重建前场次');
    addNote(ctx, qid, '重建前笔记');
    exportAllUserData(ctx);
    const before = jsonSnapshot();

    closeDb();
    writeFileSync(dbPath, '这不是 SQLite 数据库，是损坏内容', 'utf8');
    const result = await importOrRecoverFromPackDirectory(STARTER_DIR, { source: 'bundled' });
    expect(result.imported).toBe(18);

    const rebuilt = getDb();
    expect(readUserDataConflict(rebuilt)?.reason).toBe('content-rebuild');
    expect(() => exportAllUserData(rebuilt)).toThrow(UserDataConflictError);
    expect(ensureUserDataReady(rebuilt).action).toBe('conflict');
    expect(jsonSnapshot()).toEqual(before);

    const report = resolveUserDataConflictWithJson(rebuilt);
    expect(report.sessions).toBe(1);
    expect(report.notes).toBe(1);
    expect(readUserDataConflict(rebuilt)).toBeNull();
    const questionCount = rebuilt.raw
      .prepare('SELECT COUNT(*) AS c FROM questions')
      .get() as { c: number };
    // 18 道 starter 题 + 从 questions/manual.json 还原的 1 道手工作题
    expect(questionCount.c).toBe(19);
    expect(titlesOf(rebuilt)).toEqual(['重建前场次']);
    expect(verifyUserDataCounts(rebuilt).ok).toBe(true);
    expect(verifyUserDataExport().ok).toBe(true);
  });
});
