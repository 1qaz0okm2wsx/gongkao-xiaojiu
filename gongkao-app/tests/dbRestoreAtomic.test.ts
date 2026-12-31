/**
 * tests/dbRestoreAtomic.test.ts — S-7 恢复流程加固（真实 SQLite + 真实文件）。
 *
 * 覆盖：
 * 1) 安全副本是 closeDb 之前的 VACUUM INTO 一致快照：包含仅存在于 -wal 中的已提交数据；
 * 2) 当前库已损坏（非 SQLite 文件）时仍能恢复：安全副本退化为 raw 复制，恢复成功并写冲突原因；
 * 3) 当前库无法生成安全副本时取消恢复，当前数据不变、不留 staging 残留；
 * 4) 启动对账：当前库缺失 + 有效安全副本 → 原子还原（restored-safety-copy）；
 * 5) 启动对账：多份安全副本只留最新、staging/rollback 残留被清理；当前库健康且无冲突 → cleaned；
 * 6) 启动对账：存在待确认冲突 → 保留安全副本（kept）；discardRestoreSafetyCopies 清理全部副本。
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '' },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  shell: { openPath: vi.fn(async () => '') }
}));

import { closeDb, getDb, openSqlite, type DbContext } from '@main/db/client';
import {
  discardRestoreSafetyCopies,
  reconcileRestoreArtifacts,
  restoreDatabaseFromFile
} from '@main/services/dbRestore';
import { readUserDataConflict } from '@main/services/userDataConflict';
import { resetUserDataRuntimeState } from '@main/services/userDataService';

let tmpDir: string;
let templateSeq = 0;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-restore-atomic-'));
  resetUserDataRuntimeState();
});

afterEach(() => {
  resetUserDataRuntimeState();
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  delete process.env['GONGKAO_PERSONAL_DATA_DIR'];
  rmSync(tmpDir, { recursive: true, force: true });
});

function insertQuestion(ctx: DbContext, id: string, stem: string): void {
  ctx.raw
    .prepare(
      `INSERT INTO questions (id, type, stem, correct_answer, module, fingerprint, created_at, updated_at)
       VALUES (?, 'single_choice', ?, '["A"]', 'verbal', ?, 1, 1)`
    )
    .run(id, stem, `fp-${id}`);
}

/** 在独立临时目录建一个合法备份库（含一道题），返回备份文件路径。 */
async function createBackup(): Promise<string> {
  templateSeq += 1;
  const dir = path.join(tmpDir, `tpl-${templateSeq}`);
  mkdirSync(dir, { recursive: true });
  process.env['GONGKAO_DB_PATH'] = path.join(dir, 'tpl.db');
  const ctx = getDb();
  insertQuestion(ctx, 'bk-q1', '备份里的题目');
  const backupPath = path.join(tmpDir, `backup-${templateSeq}.db`);
  await ctx.raw.backup(backupPath);
  closeDb();
  return backupPath;
}

describe('S-7 恢复流程', () => {
  it('安全副本包含仅存在于 -wal 中尚未 checkpoint 的已提交数据', async () => {
    const dirA = path.join(tmpDir, 'A');
    mkdirSync(dirA, { recursive: true });
    process.env['GONGKAO_DB_PATH'] = path.join(dirA, 'cache.db');
    const ctxA = getDb();
    insertQuestion(ctxA, 'q1', 'WAL 里的题目');
    // WAL 模式下刚写入的数据在 -wal 中（未 checkpoint 前主库文件尚未包含）
    expect(existsSync(path.join(dirA, 'cache.db-wal'))).toBe(true);

    // 趁连接打开时把主库 + -wal + -shm 原样复制到 dirB（模拟「未 checkpoint 的 WAL 库」）
    const dirB = path.join(tmpDir, 'B');
    mkdirSync(dirB, { recursive: true });
    for (const suffix of ['', '-wal', '-shm']) {
      copyFileSync(path.join(dirA, `cache.db${suffix}`), path.join(dirB, `cache.db${suffix}`));
    }
    closeDb();

    const backupPath = await createBackup();
    const dbPathB = path.join(dirB, 'cache.db');
    process.env['GONGKAO_DB_PATH'] = dbPathB;
    const result = restoreDatabaseFromFile({ dbPath: dbPathB }, backupPath, {
      conflictReason: 'db-restore'
    });
    expect(result).toEqual({ restored: true, dbPath: dbPathB });

    const safeties = readdirSync(dirB).filter((name) => name.includes('.before-restore-'));
    expect(safeties).toHaveLength(1);
    const safety = openSqlite(path.join(dirB, safeties[0] as string));
    try {
      const row = safety.prepare('SELECT stem FROM questions WHERE id = ?').get('q1') as
        | { stem: string }
        | undefined;
      // 旧实现 copyFileSync 主文件会丢掉 -wal 里的 q1
      expect(row?.stem).toBe('WAL 里的题目');
    } finally {
      safety.close();
    }

    const reopened = getDb();
    expect(
      reopened.raw.prepare('SELECT stem FROM questions WHERE id = ?').get('bk-q1')
    ).toBeDefined();
    expect(reopened.raw.prepare('SELECT id FROM questions WHERE id = ?').get('q1')).toBeUndefined();
    expect(readUserDataConflict(reopened)).toMatchObject({ reason: 'db-restore' });
  });

  it('当前库已损坏时仍可恢复：安全副本退化为原样复制，恢复成功后写入冲突原因', async () => {
    const dbPath = path.join(tmpDir, 'cache.db');
    writeFileSync(dbPath, '这不是 SQLite 数据库，是损坏内容', 'utf8');
    process.env['GONGKAO_DB_PATH'] = dbPath;
    process.env['GONGKAO_PERSONAL_DATA_DIR'] = path.join(tmpDir, 'personal');
    const backupPath = await createBackup();
    process.env['GONGKAO_DB_PATH'] = dbPath;

    const result = restoreDatabaseFromFile({ dbPath }, backupPath, {
      conflictReason: 'recovery-restore'
    });
    expect(result.restored).toBe(true);
    const safeties = readdirSync(tmpDir).filter((name) => name.includes('.before-restore-'));
    expect(safeties).toHaveLength(1);
    // raw 副本保留了损坏前的原始内容，便于排查
    expect(existsSync(path.join(tmpDir, safeties[0] as string))).toBe(true);

    const ctx = getDb();
    expect(
      ctx.raw.prepare('SELECT stem FROM questions WHERE id = ?').get('bk-q1')
    ).toBeDefined();
    expect(readUserDataConflict(ctx)).toMatchObject({ reason: 'recovery-restore' });
  });

  it('无法创建安全副本（当前路径不是常规数据库文件）时取消恢复：不留 staging、不关连接', async () => {
    // currentPath 是一个目录：VACUUM INTO 与 raw 复制都会失败 → safetyKind='failed'
    const bogusDbPath = path.join(tmpDir, 'not-a-file.db');
    mkdirSync(bogusDbPath, { recursive: true });
    writeFileSync(path.join(bogusDbPath, 'keep.txt'), 'x', 'utf8');
    const backupPath = await createBackup();

    expect(() =>
      restoreDatabaseFromFile({ dbPath: bogusDbPath }, backupPath)
    ).toThrow(/无法创建恢复前的安全副本/);
    expect(readdirSync(tmpDir).filter((name) => name.includes('.restore-staging-'))).toEqual([]);
    expect(existsSync(path.join(bogusDbPath, 'keep.txt'))).toBe(true);
  });
});

describe('S-7 启动对账 reconcileRestoreArtifacts', () => {
  it('当前库缺失且存在有效安全副本时自动还原（restored-safety-copy）', () => {
    const dir = path.join(tmpDir, 'reconcile-missing');
    mkdirSync(dir, { recursive: true });
    const dbPath = path.join(dir, 'cache.db');
    process.env['GONGKAO_DB_PATH'] = dbPath;
    const ctx = getDb();
    insertQuestion(ctx, 'safe-q', '安全副本里的题目');
    closeDb();
    // 模拟「恢复替换后当前库丢失，只留下恢复前副本」
    renameSync(dbPath, `${dbPath}.before-restore-1000`);
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
    expect(existsSync(dbPath)).toBe(false);

    const result = reconcileRestoreArtifacts(dbPath);
    expect(result.action).toBe('restored-safety-copy');
    expect(existsSync(dbPath)).toBe(true);
    const raw = openSqlite(dbPath);
    try {
      const row = raw.prepare('SELECT stem FROM questions WHERE id = ?').get('safe-q') as
        | { stem: string }
        | undefined;
      expect(row?.stem).toBe('安全副本里的题目');
    } finally {
      raw.close();
    }
  });

  it('staging/rollback 残留被清理；当前库健康且无冲突 → 清理全部旧安全副本（cleaned）', () => {
    const dir = path.join(tmpDir, 'reconcile-clean');
    mkdirSync(dir, { recursive: true });
    const dbPath = path.join(dir, 'cache.db');
    process.env['GONGKAO_DB_PATH'] = dbPath;
    const ctx = getDb();
    insertQuestion(ctx, 'q1', '当前库题目');
    closeDb();

    copyFileSync(dbPath, `${dbPath}.before-restore-100`);
    copyFileSync(dbPath, `${dbPath}.before-restore-200`);
    const staging = `${dbPath}.restore-staging-5`;
    const rollback = `${dbPath}.restore-rollback-6`;
    writeFileSync(staging, 'stale staging', 'utf8');
    writeFileSync(rollback, 'stale rollback', 'utf8');

    const result = reconcileRestoreArtifacts(dbPath);
    expect(result.action).toBe('cleaned');
    expect(existsSync(staging)).toBe(false);
    expect(existsSync(rollback)).toBe(false);
    expect(readdirSync(dir).filter((name) => name.includes('.before-restore-'))).toEqual([]);
  });

  it('存在待确认冲突时只保留最新安全副本（kept）；discardRestoreSafetyCopies 清理全部副本与伴生文件', () => {
    const dir = path.join(tmpDir, 'reconcile-conflict');
    mkdirSync(dir, { recursive: true });
    const dbPath = path.join(dir, 'cache.db');
    process.env['GONGKAO_DB_PATH'] = dbPath;
    const ctx = getDb();
    insertQuestion(ctx, 'q1', '当前库题目');
    ctx.raw
      .prepare(`INSERT INTO data_meta (key, value) VALUES ('userdata.conflict', ?)`)
      .run(JSON.stringify({ reason: 'db-restore', at: 1 }));
    closeDb();

    copyFileSync(dbPath, `${dbPath}.before-restore-300`);
    const newest = `${dbPath}.before-restore-400`;
    copyFileSync(dbPath, newest);
    writeFileSync(`${newest}-wal`, 'wal', 'utf8');
    const result = reconcileRestoreArtifacts(dbPath);
    expect(result.action).toBe('kept');
    expect(readdirSync(dir).filter((name) => name.includes('.before-restore-'))).toEqual([
      'cache.db.before-restore-400',
      'cache.db.before-restore-400-wal'
    ]);
    expect(existsSync(newest)).toBe(true);

    discardRestoreSafetyCopies(dbPath);
    expect(readdirSync(dir).filter((name) => name.includes('.before-restore-'))).toEqual([]);
  });
});
