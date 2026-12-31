/**
 * tests/backupRestoreHandler.test.ts — V-4：真实执行「备份数据库 → 改动 → 从备份恢复」。
 *
 * 不是只检查按钮存在：通过 settingsHandlers 的 db:backup / db:restore（mock 只替换原生文件对话框，
 * 数据库备份/恢复走真实 better-sqlite3 与 dbRestore 服务），验证恢复后数据回到备份时点。
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import type { SaveQuestionReq } from '@main/ipc/contract';

const { showSaveDialogMock, showOpenDialogMock } = vi.hoisted(() => ({
  showSaveDialogMock: vi.fn(),
  showOpenDialogMock: vi.fn()
}));

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => process.cwd(),
    getPath: (name: string) => path.join(tmpdir(), `gongkao-bk-${name}`),
    getVersion: () => 'test',
    on: vi.fn(),
    removeListener: vi.fn()
  },
  dialog: { showSaveDialog: showSaveDialogMock, showOpenDialog: showOpenDialogMock },
  shell: { openPath: vi.fn(), showItemInFolder: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  ipcMain: { handle: vi.fn() }
}));

import { closeDb, getDb } from '@main/db/client';
import { saveQuestion } from '@main/services/questionService';
import { settingsHandlers } from '@main/ipc/handlers/settingsHandlers';

let tmpDir = '';
let dbPath = '';

const event = {} as IpcMainInvokeEvent;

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
    source: '备份恢复测试',
    year: 2026,
    cognitiveLevel: 'understand',
    material: null,
    groupId: null,
    tags: []
  };
}

function questionStems(): string[] {
  const ctx = getDb();
  return (
    ctx.raw.prepare('SELECT stem FROM questions ORDER BY stem').all() as Array<{ stem: string }>
  ).map((row) => row.stem);
}

beforeEach(() => {
  closeDb();
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-backup-handler-'));
  dbPath = path.join(tmpDir, 'cache.db');
  process.env['GONGKAO_DB_PATH'] = dbPath;
  process.env['GONGKAO_PERSONAL_DATA_DIR'] = path.join(tmpDir, 'personal');
  showSaveDialogMock.mockReset();
  showOpenDialogMock.mockReset();
});

afterEach(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  delete process.env['GONGKAO_PERSONAL_DATA_DIR'];
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('V-4 备份 / 恢复 handler 真实执行', () => {
  it('db:backup 写出可恢复的备份；db:restore 恢复后回到备份时点数据', async () => {
    const ctx = getDb();
    const saved = saveQuestion(ctx, choiceReq('备份时点的题'));
    if (saved === 'duplicate') throw new Error('测试题意外重复');
    expect(questionStems()).toEqual(['备份时点的题']);

    const backupPath = path.join(tmpDir, 'backup.db');
    const backup = settingsHandlers['db:backup'];
    if (backup === undefined) throw new Error('db:backup handler 未注册');
    showSaveDialogMock.mockResolvedValueOnce({ canceled: false, filePath: backupPath });
    const backupRes = await backup({}, event);
    expect(backupRes).toEqual({ savedPath: backupPath });
    expect(existsSync(backupPath)).toBe(true);

    // 备份后继续改动数据库
    const extra = saveQuestion(ctx, choiceReq('备份之后新增的题'));
    if (extra === 'duplicate') throw new Error('测试题意外重复');
    expect(questionStems()).toEqual(['备份之后新增的题', '备份时点的题']);

    const restore = settingsHandlers['db:restore'];
    if (restore === undefined) throw new Error('db:restore handler 未注册');
    showOpenDialogMock.mockResolvedValueOnce({ canceled: false, filePaths: [backupPath] });
    const restoreRes = await restore({}, event);
    expect(restoreRes.restored).toBe(true);
    expect(restoreRes.dbPath).toBe(dbPath);

    // 恢复后重新打开的库回到备份时点：新增题消失、原题仍在
    closeDb();
    expect(questionStems()).toEqual(['备份时点的题']);
  });

  it('取消对话框时不写备份/不执行恢复', async () => {
    const ctx = getDb();
    saveQuestion(ctx, choiceReq('取消路径题'));
    const backup = settingsHandlers['db:backup'];
    const restore = settingsHandlers['db:restore'];
    if (backup === undefined || restore === undefined) throw new Error('备份/恢复 handler 未注册');

    showSaveDialogMock.mockResolvedValueOnce({ canceled: true, filePath: undefined });
    expect(await backup({}, event)).toEqual({ savedPath: null });

    showOpenDialogMock.mockResolvedValueOnce({ canceled: true, filePaths: [] });
    expect(await restore({}, event)).toEqual({ restored: false, dbPath: null });
    expect(questionStems()).toEqual(['取消路径题']);
  });
});
