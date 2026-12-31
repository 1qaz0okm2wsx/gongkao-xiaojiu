/**
 * tests/importAsync.test.ts — F-12：内容包 / 源题库导入走异步分批导入（executeImportAsync），
 * 不再用同步 executeImport 长时间阻塞主进程事件循环；分片/批次之间确实让出事件循环。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spy = vi.hoisted(() => ({
  syncCalls: [] as string[],
  asyncCalls: [] as string[]
}));

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => process.cwd(),
    getPath: () => '',
    getVersion: () => 'test'
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() }
}));

vi.mock('@main/services/importer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/services/importer')>();
  return {
    ...actual,
    executeImport: (...args: Parameters<typeof actual.executeImport>) => {
      spy.syncCalls.push(args[5]?.sourceFile ?? '(none)');
      return actual.executeImport(...args);
    },
    executeImportAsync: async (...args: Parameters<typeof actual.executeImportAsync>) => {
      spy.asyncCalls.push(args[5]?.sourceFile ?? '(none)');
      return actual.executeImportAsync(...args);
    }
  };
});

import { closeDb, getDb } from '@main/db/client';
import { importContentPackFromDirectory } from '@main/services/contentPackService';

const STARTER_DIR = path.join(process.cwd(), 'tests', 'fixtures', 'starter');

let tmpDir: string;

beforeEach(() => {
  spy.syncCalls.length = 0;
  spy.asyncCalls.length = 0;
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-import-async-'));
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'gongkao.db');
});

afterEach(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('F-12 导入改走 executeImportAsync', () => {
  it('内容包导入只调用 executeImportAsync，并携带分片批次来源', async () => {
    const ctx = getDb();
    const result = await importContentPackFromDirectory(ctx, STARTER_DIR, { source: 'directory' });
    expect(result.failures).toEqual([]);
    expect(result.imported).toBe(18);
    expect(spy.syncCalls).toEqual([]);
    expect(spy.asyncCalls.length).toBeGreaterThan(0);
    expect(spy.asyncCalls.every((name) => name.startsWith('content-pack:starter/'))).toBe(true);
    const count = ctx.raw.prepare('SELECT COUNT(*) AS c FROM questions').get() as { c: number };
    expect(count.c).toBe(18);
  });

  it('导入期间事件循环能让出（setImmediate 在导入完成前执行）', async () => {
    const ctx = getDb();
    const order: string[] = [];
    const timer = setImmediate(() => {
      order.push('tick');
    });
    const result = await importContentPackFromDirectory(ctx, STARTER_DIR, { source: 'directory' });
    clearImmediate(timer);
    expect(result.imported).toBe(18);
    expect(order).toEqual(['tick']);
  });

  it('src/main/services 中不再调用同步 executeImport（仅保留 executeImportAsync）', () => {
    for (const file of ['contentPackService.ts', 'sourceLibraryService.ts']) {
      const source = readFileSync(
        path.join(process.cwd(), 'src', 'main', 'services', file),
        'utf8'
      );
      // 匹配 `executeImport(` 但不匹配 `executeImportAsync(`
      expect(source).not.toMatch(/\bexecuteImport\s*\(/);
      expect(source).toMatch(/\bexecuteImportAsync\s*\(/);
    }
  });
});
