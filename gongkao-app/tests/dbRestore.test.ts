/**
 * tests/dbRestore.test.ts — 数据库备份恢复（db:restore）真实 SQLite 测试。
 *
 * 覆盖：
 * 1) 成功恢复：备份时的题目 / 会话 / 作答被还原，备份后新增的数据被覆盖；
 * 2) 非法文件（文本 / 空文件 / 缺核心表）抛可读错误且当前库完全不受影响；
 * 3) 备份文件不存在时抛错且当前库不受影响；
 * 4) handler 层取消语义：对话框取消返回 { restored:false, dbPath:null }；
 * 5) 旧版本（v3）备份恢复后由 getDb 自动迁移到最新 schema。
 */
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';

const { showOpenDialogMock } = vi.hoisted(() => ({ showOpenDialogMock: vi.fn() }));

vi.mock('electron', () => ({
  app: { getPath: () => '' },
  dialog: { showOpenDialog: showOpenDialogMock },
  shell: { openPath: vi.fn(async () => '') }
}));

import { closeDb, getDb, openSqlite, SCHEMA_VERSION, type DbContext } from '@main/db/client';
import { restoreDatabaseFromFile } from '@main/services/dbRestore';
import { settingsHandlers } from '@main/ipc/handlers/settingsHandlers';

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-restore-'));
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'gongkao.db');
  showOpenDialogMock.mockReset();
});

afterEach(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  rmSync(tmpDir, { recursive: true, force: true });
});

/** 插入一道最小可用的题目（真实表结构由 getDb 建出） */
function insertQuestion(ctx: DbContext, id: string, stem: string): void {
  ctx.raw
    .prepare(
      `INSERT INTO questions (id, type, stem, correct_answer, module, fingerprint, created_at, updated_at)
       VALUES (?, 'single_choice', ?, '["A"]', 'verbal', ?, 1, 1)`
    )
    .run(id, stem, `fp-${id}`);
}

function insertSession(ctx: DbContext, id: string, title: string): void {
  ctx.raw
    .prepare(
      `INSERT INTO practice_sessions (id, mode, title, question_ids, started_at, total_questions)
       VALUES (?, 'sequential', ?, '["q1"]', 1000, 1)`
    )
    .run(id, title);
}

function insertAnswer(ctx: DbContext, id: string, sessionId: string, questionId: string): void {
  ctx.raw
    .prepare(
      `INSERT INTO answer_records (id, session_id, question_id, user_answer, is_correct, answered_at)
       VALUES (?, ?, ?, '"A"', 1, 1100)`
    )
    .run(id, sessionId, questionId);
}

function count(ctx: DbContext, table: 'questions' | 'practice_sessions' | 'answer_records'): number {
  const row = ctx.raw.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number };
  return row.c;
}

describe('restoreDatabaseFromFile 成功恢复', () => {
  it('还原备份时的题目 / 会话 / 作答，覆盖备份后新增的数据，并保留恢复前安全副本', async () => {
    const ctx = getDb();
    insertQuestion(ctx, 'q1', '备份时的题目');
    insertSession(ctx, 's1', '备份时的会话');
    insertAnswer(ctx, 'r1', 's1', 'q1');

    const backupPath = path.join(tmpDir, 'backup.db');
    await ctx.raw.backup(backupPath);

    // 备份后再写入新题：恢复后应消失
    insertQuestion(ctx, 'q2', '备份后新增的题目');
    expect(count(getDb(), 'questions')).toBe(2);

    const result = restoreDatabaseFromFile(ctx, backupPath);
    expect(result).toEqual({ restored: true, dbPath: ctx.dbPath });

    const reopened = getDb();
    expect(reopened.dbPath).toBe(ctx.dbPath);
    expect(count(reopened, 'questions')).toBe(1);
    expect(count(reopened, 'practice_sessions')).toBe(1);
    expect(count(reopened, 'answer_records')).toBe(1);

    const question = reopened.raw.prepare('SELECT stem FROM questions WHERE id = ?').get('q1') as
      | { stem: string }
      | undefined;
    expect(question?.stem).toBe('备份时的题目');
    expect(reopened.raw.prepare('SELECT id FROM questions WHERE id = ?').get('q2')).toBeUndefined();

    const session = reopened.raw
      .prepare('SELECT title FROM practice_sessions WHERE id = ?')
      .get('s1') as { title: string } | undefined;
    expect(session?.title).toBe('备份时的会话');

    const record = reopened.raw
      .prepare('SELECT user_answer, is_correct FROM answer_records WHERE id = ?')
      .get('r1') as { user_answer: string; is_correct: number } | undefined;
    expect(record).toEqual({ user_answer: '"A"', is_correct: 1 });

    // S-7：成功后保留恢复前安全副本（.before-restore-<ts>），由下次启动对账 / 冲突解除时清理；
    // 副本是恢复前库的一致快照（含备份后新增的 q2）。
    const safetyCopies = readdirSync(tmpDir).filter((name) => name.includes('.before-restore-'));
    expect(safetyCopies).toHaveLength(1);
    const safetyPath = path.join(tmpDir, safetyCopies[0] as string);
    const safety = openSqlite(safetyPath);
    try {
      const before = safety.prepare('SELECT stem FROM questions WHERE id = ?').get('q2') as
        | { stem: string }
        | undefined;
      expect(before?.stem).toBe('备份后新增的题目');
    } finally {
      safety.close();
    }
  });
});

describe('非法备份不会影响当前数据库', () => {
  it('文本文件 / 空文件 / 缺核心表的 SQLite 均抛错，当前连接与数据保持不变', () => {
    const ctx = getDb();
    insertQuestion(ctx, 'q1', '当前库题目');
    insertSession(ctx, 's1', '当前库会话');
    insertAnswer(ctx, 'r1', 's1', 'q1');

    const textPath = path.join(tmpDir, 'not-a-db.txt');
    writeFileSync(textPath, '这不是 SQLite 数据库', 'utf-8');

    const emptyPath = path.join(tmpDir, 'empty.db');
    writeFileSync(emptyPath, '', 'utf-8');

    const missingTablesPath = path.join(tmpDir, 'missing-tables.db');
    const other = openSqlite(missingTablesPath);
    other.exec('CREATE TABLE something_else (id INTEGER PRIMARY KEY)');
    other.close();

    for (const invalidPath of [textPath, emptyPath, missingTablesPath]) {
      expect(() => restoreDatabaseFromFile(ctx, invalidPath)).toThrow(
        /不是有效的公考小究备份|备份文件已损坏/
      );

      // 校验失败发生在关闭当前库之前：连接与数据都应原样保留
      expect(getDb()).toBe(ctx);
      expect(count(ctx, 'questions')).toBe(1);
      expect(count(ctx, 'practice_sessions')).toBe(1);
      expect(count(ctx, 'answer_records')).toBe(1);
    }

    // 缺表错误给出明确原因
    expect(() => restoreDatabaseFromFile(ctx, missingTablesPath)).toThrow(/缺少核心表/);
  });

  it('备份文件不存在时抛错，当前库不受影响', () => {
    const ctx = getDb();
    insertQuestion(ctx, 'q1', '当前库题目');

    expect(() => restoreDatabaseFromFile(ctx, path.join(tmpDir, 'nope.db'))).toThrow(
      /备份文件不存在/
    );
    expect(getDb()).toBe(ctx);
    expect(count(ctx, 'questions')).toBe(1);
  });
});

describe('db:restore handler 取消语义', () => {
  it('用户取消文件对话框时返回 { restored:false, dbPath:null } 且不改动数据库', async () => {
    const ctx = getDb();
    insertQuestion(ctx, 'q1', '当前库题目');

    showOpenDialogMock.mockResolvedValueOnce({ canceled: true, filePaths: [] });

    const handler = settingsHandlers['db:restore'];
    expect(handler).toBeDefined();
    const result = await handler!({}, {} as IpcMainInvokeEvent);

    expect(result).toEqual({ restored: false, dbPath: null });
    expect(getDb()).toBe(ctx);
    expect(count(ctx, 'questions')).toBe(1);

    const options = showOpenDialogMock.mock.calls[0]?.[0] as {
      title: string;
      properties: string[];
      filters: Array<{ name: string; extensions: string[] }>;
    };
    expect(options.title).toBe('从备份恢复数据库');
    expect(options.properties).toEqual(['openFile']);
    expect(options.filters).toEqual([
      { name: 'SQLite 数据库', extensions: ['db', 'sqlite', 'sqlite3'] }
    ]);
  });
});

describe('旧版本备份恢复后自动迁移', () => {
  it('v3 备份（无 study_mode / question_latest_outcome）恢复后升级到最新 schema', () => {
    // 构造 v3 老库备份（含四张核心表）
    const legacyPath = path.join(tmpDir, 'legacy-v3.db');
    const legacy = openSqlite(legacyPath);
    legacy.exec(`
      CREATE TABLE questions (
        id TEXT PRIMARY KEY, type TEXT NOT NULL, stem TEXT NOT NULL, options TEXT,
        correct_answer TEXT NOT NULL, explanation TEXT NOT NULL DEFAULT '',
        module TEXT NOT NULL, sub_module TEXT NOT NULL DEFAULT '',
        difficulty INTEGER NOT NULL DEFAULT 3, source TEXT NOT NULL DEFAULT '',
        year INTEGER, cognitive_level TEXT, material TEXT, group_id TEXT,
        fingerprint TEXT NOT NULL, import_batch_id TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE practice_sessions (
        id TEXT PRIMARY KEY, mode TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
        paper_config TEXT, question_ids TEXT NOT NULL DEFAULT '[]',
        started_at INTEGER NOT NULL, finished_at INTEGER,
        total_questions INTEGER NOT NULL DEFAULT 0, answered_count INTEGER NOT NULL DEFAULT 0,
        correct_count INTEGER NOT NULL DEFAULT 0, total_time_seconds INTEGER NOT NULL DEFAULT 0,
        duration_seconds INTEGER
      );
      CREATE TABLE answer_records (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES practice_sessions(id) ON DELETE CASCADE,
        question_id TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
        user_answer TEXT, is_correct INTEGER, time_spent_seconds INTEGER NOT NULL DEFAULT 0,
        error_reason_tag TEXT, marked_uncertain INTEGER NOT NULL DEFAULT 0,
        marked_favorite INTEGER NOT NULL DEFAULT 0, redo_count INTEGER NOT NULL DEFAULT 0,
        last_redo_at INTEGER, answered_at INTEGER NOT NULL
      );
      CREATE TABLE notes (
        id TEXT PRIMARY KEY, target_type TEXT NOT NULL, target_id TEXT,
        title TEXT NOT NULL DEFAULT '', content_markdown TEXT NOT NULL DEFAULT '',
        content_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      INSERT INTO questions (id, type, stem, correct_answer, module, fingerprint, created_at, updated_at)
      VALUES ('old-q1', 'single_choice', '老备份题目', '["A"]', 'verbal', 'old-fp1', 1, 1);
      INSERT INTO practice_sessions (id, mode, question_ids, started_at)
      VALUES ('old-s1', 'sequential', '["old-q1"]', 1000);
      INSERT INTO answer_records (id, session_id, question_id, user_answer, is_correct, answered_at)
      VALUES ('old-r1', 'old-s1', 'old-q1', '"B"', 0, 1100);
    `);
    legacy.pragma('user_version = 3', { simple: true });
    legacy.close();

    const ctx = getDb();
    const result = restoreDatabaseFromFile(ctx, legacyPath);
    expect(result.restored).toBe(true);

    const reopened = getDb();
    expect(reopened.raw.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);

    // 列迁移：study_mode 补列且默认 0
    const sessionCols = reopened.raw.pragma('table_info(practice_sessions)') as Array<{
      name: string;
    }>;
    expect(sessionCols.some((col) => col.name === 'study_mode')).toBe(true);

    // 版本迁移：物化表已建并从 answer_records 回填
    const outcome = reopened.raw
      .prepare('SELECT is_correct FROM question_latest_outcome WHERE question_id = ?')
      .get('old-q1') as { is_correct: number } | undefined;
    expect(outcome?.is_correct).toBe(0);
  });
});
