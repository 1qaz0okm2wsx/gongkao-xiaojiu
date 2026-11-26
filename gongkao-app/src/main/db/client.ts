/**
 * db/client.ts — better-sqlite3 连接与初始化。
 *
 * - 数据库文件位于 app.getPath('userData')（Windows: %APPDATA%/公考刷题工作台/）。
 * - 可用环境变量 GONGKAO_DB_PATH 覆盖（开发 / 测试用）。
 * - 首次启动执行内嵌 DDL 建表（幂等，CREATE TABLE IF NOT EXISTS）；
 *   若存在 drizzle-kit 生成的迁移目录则尝试走正式迁移，失败时回退内嵌 DDL。
 * - 尝试创建 FTS5 虚拟表用于笔记全文搜索；不支持时降级为 LIKE 查询。
 *
 * 注意：本文件只能在主进程 import（依赖 electron 与原生模块）。
 */
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { app } from 'electron';
import * as schema from './schema';
import { queryOne } from './sql';

export type OrmDatabase = BetterSQLite3Database<typeof schema>;

export interface DbContext {
  /** 原生 better-sqlite3 连接（原始 SQL / 事务用） */
  raw: Database.Database;
  /** Drizzle ORM 实例（类型安全查询用） */
  orm: OrmDatabase;
  /** FTS5 是否可用（笔记全文搜索） */
  ftsAvailable: boolean;
  dbPath: string;
}

let context: DbContext | null = null;

/** 首次建表的内嵌 DDL（与 schema.ts 保持一致；幂等） */
const BOOTSTRAP_DDL = `
CREATE TABLE IF NOT EXISTS questions (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  stem TEXT NOT NULL,
  options TEXT,
  correct_answer TEXT NOT NULL,
  explanation TEXT NOT NULL DEFAULT '',
  module TEXT NOT NULL,
  sub_module TEXT NOT NULL DEFAULT '',
  difficulty INTEGER NOT NULL DEFAULT 3,
  source TEXT NOT NULL DEFAULT '',
  year INTEGER,
  cognitive_level TEXT,
  material TEXT,
  group_id TEXT,
  fingerprint TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS questions_fingerprint_uq ON questions (fingerprint);
CREATE INDEX IF NOT EXISTS questions_module_sub_diff_idx ON questions (module, sub_module, difficulty);
CREATE INDEX IF NOT EXISTS questions_source_idx ON questions (source);
CREATE INDEX IF NOT EXISTS questions_year_idx ON questions (year);
CREATE INDEX IF NOT EXISTS questions_group_idx ON questions (group_id);
CREATE INDEX IF NOT EXISTS questions_created_idx ON questions (created_at);

CREATE TABLE IF NOT EXISTS tags (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'custom'
);
CREATE UNIQUE INDEX IF NOT EXISTS tags_name_uq ON tags (name);

CREATE TABLE IF NOT EXISTS question_tags (
  question_id TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (question_id, tag_id)
);
CREATE INDEX IF NOT EXISTS question_tags_tag_idx ON question_tags (tag_id);

CREATE TABLE IF NOT EXISTS practice_sessions (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  paper_config TEXT,
  question_ids TEXT NOT NULL DEFAULT '[]',
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  total_questions INTEGER NOT NULL DEFAULT 0,
  answered_count INTEGER NOT NULL DEFAULT 0,
  correct_count INTEGER NOT NULL DEFAULT 0,
  total_time_seconds INTEGER NOT NULL DEFAULT 0,
  duration_seconds INTEGER
);
CREATE INDEX IF NOT EXISTS practice_sessions_started_idx ON practice_sessions (started_at);

CREATE TABLE IF NOT EXISTS answer_records (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES practice_sessions(id) ON DELETE CASCADE,
  question_id TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  user_answer TEXT,
  is_correct INTEGER,
  time_spent_seconds INTEGER NOT NULL DEFAULT 0,
  error_reason_tag TEXT,
  marked_uncertain INTEGER NOT NULL DEFAULT 0,
  marked_favorite INTEGER NOT NULL DEFAULT 0,
  redo_count INTEGER NOT NULL DEFAULT 0,
  last_redo_at INTEGER,
  answered_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS answer_records_session_question_uq ON answer_records (session_id, question_id);
CREATE INDEX IF NOT EXISTS answer_records_session_idx ON answer_records (session_id);
CREATE INDEX IF NOT EXISTS answer_records_question_correct_idx ON answer_records (question_id, is_correct);
CREATE INDEX IF NOT EXISTS answer_records_answered_at_idx ON answer_records (answered_at);
CREATE INDEX IF NOT EXISTS answer_records_error_reason_idx ON answer_records (is_correct, error_reason_tag);
CREATE INDEX IF NOT EXISTS answer_records_favorite_idx ON answer_records (marked_favorite);

CREATE TABLE IF NOT EXISTS notes (
  id TEXT PRIMARY KEY,
  target_type TEXT NOT NULL,
  target_id TEXT,
  title TEXT NOT NULL DEFAULT '',
  content_markdown TEXT NOT NULL DEFAULT '',
  content_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS notes_target_idx ON notes (target_type, target_id);
CREATE INDEX IF NOT EXISTS notes_updated_idx ON notes (updated_at);

CREATE TABLE IF NOT EXISTS essay_drafts (
  id TEXT PRIMARY KEY,
  question_id TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  draft_content TEXT NOT NULL DEFAULT '',
  ai_feedback TEXT,
  self_assessment_score INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS essay_drafts_question_time_idx ON essay_drafts (question_id, created_at);

CREATE TABLE IF NOT EXISTS ai_analyses (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  input_snapshot TEXT,
  output_markdown TEXT NOT NULL,
  model_used TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ai_analyses_created_idx ON ai_analyses (created_at);

CREATE TABLE IF NOT EXISTS special_drills (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  target_module TEXT,
  target_tags TEXT NOT NULL DEFAULT '[]',
  question_ids TEXT NOT NULL DEFAULT '[]',
  generated_by TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS special_drills_created_idx ON special_drills (created_at);

CREATE TABLE IF NOT EXISTS app_kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

/**
 * 笔记全文搜索虚拟表（FTS5）。
 *
 * 分词器必须是 trigram：默认的 unicode61 把整句中文当成一个词，搜“中心理解”永远命中不了含它的笔记；
 * trigram 支持任意 ≥3 字符的子串检索（与 LIKE 语义一致，但有索引），<3 字符的关键词由 notesService 回退 LIKE。
 * 不支持 trigram 的旧 SQLite 会抛错，调用方捕获后降级为 LIKE。
 */
const FTS_DDL = `
CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
  note_id UNINDEXED,
  title,
  content,
  tokenize = 'trigram'
);
`;

/**
 * better-sqlite3 原生模块定位（Electron 与 Node 的 ABI 不同，二进制不能混用）。
 * - Electron 内（开发运行 / 打包后的应用）：默认位置 build/Release/better_sqlite3.node 即 Electron ABI 版本，无需指定。
 * - 纯 Node（Vitest 集成 / 性能测试）：默认位置是 Electron ABI 的二进制，Node 加载会报 NODE_MODULE_VERSION 不匹配，
 *   改用 scripts/native-setup.mjs 预先安放的 Node ABI 副本 build/Release/node/better_sqlite3.node。
 *   纯 Node 环境直接 npm install（未经上述脚本处理）时默认位置本就是 Node 版本，副本不存在 → 返回 undefined 走默认解析。
 */
function resolveNativeBinding(): string | undefined {
  if (process.versions.electron !== undefined) return undefined;
  const override = process.env['GONGKAO_SQLITE_BINDING'];
  if (override !== undefined && override.length > 0 && existsSync(override)) {
    return override;
  }
  const nodeCopy = path.join(
    process.cwd(),
    'node_modules',
    'better-sqlite3',
    'build',
    'Release',
    'node',
    'better_sqlite3.node'
  );
  return existsSync(nodeCopy) ? nodeCopy : undefined;
}

function resolveDbPath(): string {
  const override = process.env['GONGKAO_DB_PATH'];
  if (override !== undefined && override.length > 0) {
    return override;
  }
  return path.join(app.getPath('userData'), 'gongkao.db');
}

/** 查询现有 notes_fts 的建表 SQL（不存在时返回 null） */
function readFtsTableSql(raw: Database.Database): string | null {
  const row = queryOne<{ sql: string | null }>(
    raw,
    `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'notes_fts'`
  );
  return row?.sql ?? null;
}

/** 用现有 notes 表重建 FTS 索引（迁移 / 建表后调用） */
function rebuildNoteFts(raw: Database.Database): void {
  raw.exec('DELETE FROM notes_fts');
  raw.exec(`INSERT INTO notes_fts (note_id, title, content) SELECT id, title, content_markdown FROM notes`);
}

function initFts(raw: Database.Database): boolean {
  try {
    const existing = readFtsTableSql(raw);
    if (existing !== null && !/trigram/i.test(existing)) {
      // 旧库是 unicode61 分词（中文子串检索失效）：重建为 trigram
      console.log('[db] notes_fts 分词器迁移：unicode61 -> trigram');
      raw.exec('DROP TABLE notes_fts');
      raw.exec(FTS_DDL);
      rebuildNoteFts(raw);
    } else {
      const before = readFtsTableSql(raw);
      raw.exec(FTS_DDL);
      if (before === null) rebuildNoteFts(raw);
    }
    return true;
  } catch (error) {
    // FTS5 / trigram 不可用：降级为 LIKE 搜索，不影响其他功能
    console.warn('[db] FTS5 unavailable, notes search falls back to LIKE:', error);
    return false;
  }
}

/**
 * 列级增量迁移（幂等）：CREATE TABLE IF NOT EXISTS 无法覆盖「老库 + 新版代码加列」的场景，
 * drizzle 查询引用新列时老库会报 no such column。schema 演进时在此登记，启动时逐项检查补列，
 * 并以 PRAGMA user_version 记录库结构版本。
 */
const SCHEMA_VERSION = 1;
const COLUMN_MIGRATIONS: Array<{ table: string; column: string; ddl: string }> = [
  // 登记格式示例（发布后加列时追加，勿删历史条目）：
  // { table: 'questions', column: 'explanation_md', ddl: "ALTER TABLE questions ADD COLUMN explanation_md TEXT NOT NULL DEFAULT ''" }
];

function migrateColumns(raw: Database.Database): void {
  for (const m of COLUMN_MIGRATIONS) {
    const cols = raw.pragma(`table_info(${m.table})`) as Array<{ name: string }>;
    if (cols.some((c) => c.name === m.column)) continue;
    raw.exec(m.ddl);
    console.log(`[db] 列迁移：${m.table}.${m.column} 已补列`);
  }
  const version = raw.pragma('user_version', { simple: true }) as number;
  if (version < SCHEMA_VERSION) raw.pragma(`user_version = ${SCHEMA_VERSION}`, { simple: true });
}

/** 以运行时对应的原生二进制打开一个 SQLite 连接（主进程、测试共用） */
export function openSqlite(dbPath: string): Database.Database {
  return new Database(dbPath, { nativeBinding: resolveNativeBinding() });
}

/**
 * 获取（或创建）数据库上下文。线程安全：主进程内为单线程事件循环，惰性单例即可。
 */
export function getDb(): DbContext {
  if (context !== null) return context;

  const dbPath = resolveDbPath();
  mkdirSync(path.dirname(dbPath), { recursive: true });

  const raw = openSqlite(dbPath);
  raw.pragma('journal_mode = WAL');
  raw.pragma('foreign_keys = ON');

  raw.exec(BOOTSTRAP_DDL);
  migrateColumns(raw);
  const ftsAvailable = initFts(raw);

  const orm = drizzle(raw, { schema });
  context = { raw, orm, ftsAvailable, dbPath };
  return context;
}

/** 关闭连接（应用退出时调用） */
export function closeDb(): void {
  if (context !== null) {
    context.raw.close();
    context = null;
  }
}

/** FTS 同步：笔记写入后重建该笔记的索引行（外部内容模式的手动同步） */
export function syncNoteFts(raw: Database.Database, noteId: string, title: string, content: string): void {
  raw.prepare('DELETE FROM notes_fts WHERE note_id = ?').run(noteId);
  raw
    .prepare('INSERT INTO notes_fts (note_id, title, content) VALUES (?, ?, ?)')
    .run(noteId, title, content);
}

/** FTS 同步：删除笔记时清理索引行 */
export function deleteNoteFts(raw: Database.Database, noteId: string): void {
  raw.prepare('DELETE FROM notes_fts WHERE note_id = ?').run(noteId);
}

export { schema };
