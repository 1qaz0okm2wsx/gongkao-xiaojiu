/**
 * tests/migration.test.ts — 迁移框架真实验证（老库升级路径）。
 *
 * 最高风险场景：用户的既有数据库（v3，无 question_latest_outcome 表、无 study_mode 列）升级时，
 * 必须自动建表 + 回填数据，且回填口径与 ATTEMPTED_SQL 一致；重跑迁移必须幂等。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));

import { closeDb, getDb, openSqlite, SCHEMA_VERSION } from '@main/db/client';

let tmpDir: string | null = null;

afterEach(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  if (tmpDir !== null) {
    rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = null;
  }
});

/** 构造一个「v3 老库」：有 v3 的全部表与数据，但没有 question_latest_outcome */
function buildLegacyV3Database(dbPath: string): void {
  const raw = openSqlite(dbPath);
  raw.pragma('foreign_keys = ON');
  // v3 时期的表结构（不含 question_latest_outcome）
  raw.exec(`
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
  `);
  // v3 老库数据：q1 答错、q2 答对、q3 只浏览未作答、q4 从未做
  raw.exec(`
    INSERT INTO questions (id, type, stem, correct_answer, module, fingerprint, created_at, updated_at)
    VALUES ('q1','single_choice','老库题一','["A"]','verbal','f1',1,1),
           ('q2','single_choice','老库题二','["A"]','verbal','f2',1,1),
           ('q3','single_choice','老库题三','["A"]','verbal','f3',1,1),
           ('q4','single_choice','老库题四','["A"]','verbal','f4',1,1);
    INSERT INTO practice_sessions (id, mode, question_ids, started_at)
    VALUES ('s1','sequential','[]',1);
    INSERT INTO answer_records (id, session_id, question_id, user_answer, is_correct, answered_at)
    VALUES ('r1','s1','q1','"B"',0,1000),
           ('r2','s1','q2','"A"',1,1001),
           ('r3','s1','q3',NULL,NULL,1002);
  `);
  raw.pragma('user_version = 3', { simple: true });
  raw.close();
}

describe('迁移框架：v3 老库升级到最新版本（真实 SQLite）', () => {
  it('自动建 question_latest_outcome 表并按 ATTEMPTED_SQL 口径回填；补 study_mode 列', () => {
    tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-mig-'));
    const dbPath = path.join(tmpDir, 'legacy.db');
    buildLegacyV3Database(dbPath);

    // 用真实启动路径打开（会跑 BOOTSTRAP_DDL + 列迁移 + 版本迁移）
    process.env['GONGKAO_DB_PATH'] = dbPath;
    const ctx = getDb();

    // 版本推进到最新（SCHEMA_VERSION，当前 16 = v15 源索引 subject + v16 模块日汇总表）
    const version = ctx.raw.pragma('user_version', { simple: true }) as number;
    expect(version).toBe(SCHEMA_VERSION);

    // 老库补列：背题模式标记默认 0（做题模式）
    const sessionCols = ctx.raw.pragma('table_info(practice_sessions)') as Array<{ name: string }>;
    expect(sessionCols.some((c) => c.name === 'study_mode')).toBe(true);
    const legacySession = ctx.raw
      .prepare('SELECT study_mode FROM practice_sessions WHERE id = ?')
      .get('s1') as { study_mode: number };
    expect(legacySession.study_mode).toBe(0);

    // v6：题目图片属性补列 + papers 表
    const questionCols = ctx.raw.pragma('table_info(questions)') as Array<{ name: string }>;
    expect(questionCols.some((c) => c.name === 'has_images')).toBe(true);
    expect(questionCols.some((c) => c.name === 'image_count')).toBe(true);
    const paperTable = ctx.raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'papers'")
      .get() as { name: string } | undefined;
    expect(paperTable?.name).toBe('papers');

    // 物化表已建 + 回填
    const rows = ctx.raw
      .prepare('SELECT question_id, is_correct FROM question_latest_outcome ORDER BY question_id')
      .all() as Array<{ question_id: string; is_correct: number | null }>;
    const map = new Map(rows.map((r) => [r.question_id, r.is_correct]));

    expect(map.get('q1')).toBe(0); // 答错
    expect(map.get('q2')).toBe(1); // 答对
    // q3 只有「仅浏览」记录（is_correct NULL 且答案为 NULL）→ 不进物化表（= 未做）
    expect(map.has('q3')).toBe(false);
    expect(map.has('q4')).toBe(false);
  });

  it('迁移幂等：重复打开库不会重复回填或报错', () => {
    tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-mig2-'));
    const dbPath = path.join(tmpDir, 'legacy.db');
    buildLegacyV3Database(dbPath);

    process.env['GONGKAO_DB_PATH'] = dbPath;
    const first = getDb();
    const count1 = (first.raw.prepare('SELECT COUNT(*) AS c FROM question_latest_outcome').get() as { c: number }).c;
    closeDb();

    // 二次打开（模拟再次启动应用）
    const second = getDb();
    const count2 = (second.raw.prepare('SELECT COUNT(*) AS c FROM question_latest_outcome').get() as { c: number }).c;
    expect(count2).toBe(count1);
    expect(count2).toBe(2); // q1 + q2
  });

  it('新建空库直接到最新版本，物化表存在且为空', () => {
    tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-mig3-'));
    process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'fresh.db');

    const ctx = getDb();
    expect(ctx.raw.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    const sessionCols = ctx.raw.pragma('table_info(practice_sessions)') as Array<{ name: string }>;
    expect(sessionCols.some((c) => c.name === 'study_mode')).toBe(true);
    const row = ctx.raw.prepare('SELECT COUNT(*) AS c FROM question_latest_outcome').get() as { c: number };
    expect(row.c).toBe(0);
    // 表存在性（能查询即存在）
    const cols = ctx.raw.pragma('table_info(question_latest_outcome)') as Array<{ name: string }>;
    expect(cols.map((c) => c.name).sort()).toEqual(
      ['answered_at', 'answered_count', 'is_correct', 'question_id'].sort()
    );
  });

});
