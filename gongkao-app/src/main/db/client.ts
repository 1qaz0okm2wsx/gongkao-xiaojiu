/**
 * db/client.ts — better-sqlite3 连接与初始化。
 *
 * - 数据库文件位于 app.getPath('userData')（Windows: %APPDATA%/公考小究/）。
 * - 可用环境变量 GONGKAO_DB_PATH 覆盖（开发 / 测试用）。
 * - 首次启动执行内嵌 DDL 建表（幂等，CREATE TABLE IF NOT EXISTS），
 *   之后按 `user_version` 执行代码内的版本化迁移（MIGRATIONS）。
 *   **运行期唯一真源是 BOOTSTRAP_DDL + MIGRATIONS；不再读取 drizzle-kit 迁移目录。**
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
/**
 * Q-4：模块正确率日粒度汇总表 + 触发器维护。
 *
 * `moduleSummary` 原实现每次 GROUP BY 全量 answer_records JOIN questions，扫描量随作答数线性增长。
 * 改为按「本地自然日 + 模块」累计 answered/correct/time_count/sum_time/sum_sq（均值和总体标准差可由
 * 和式精确还原），由触发器在 answer_records 增删改、题目删除/换模块时同步维护。
 * `moduleSummary` 对 days 筛选仍保留精确边界：整日走汇总表，cutoff 所在日走原始记录补齐。
 */
const MODULE_DAILY_STATS_DDL = `
CREATE TABLE IF NOT EXISTS module_daily_stats (
  day TEXT NOT NULL,
  module TEXT NOT NULL,
  answered INTEGER NOT NULL DEFAULT 0,
  correct INTEGER NOT NULL DEFAULT 0,
  time_count INTEGER NOT NULL DEFAULT 0,
  sum_time REAL NOT NULL DEFAULT 0,
  sum_sq REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (day, module)
);

CREATE TRIGGER IF NOT EXISTS answer_records_mds_insert
AFTER INSERT ON answer_records
WHEN NEW.is_correct IS NOT NULL
BEGIN
  INSERT OR IGNORE INTO module_daily_stats (day, module, answered, correct, time_count, sum_time, sum_sq)
  SELECT strftime('%Y-%m-%d', NEW.answered_at / 1000, 'unixepoch', 'localtime'), q.module, 0, 0, 0, 0, 0
  FROM questions q WHERE q.id = NEW.question_id;
  UPDATE module_daily_stats
  SET answered = answered + 1,
      correct = correct + NEW.is_correct,
      time_count = time_count + (CASE WHEN NEW.time_spent_seconds IS NOT NULL THEN 1 ELSE 0 END),
      sum_time = sum_time + COALESCE(NEW.time_spent_seconds, 0),
      sum_sq = sum_sq + COALESCE(NEW.time_spent_seconds, 0) * COALESCE(NEW.time_spent_seconds, 0)
  WHERE day = strftime('%Y-%m-%d', NEW.answered_at / 1000, 'unixepoch', 'localtime')
    AND module = (SELECT q.module FROM questions q WHERE q.id = NEW.question_id);
END;

CREATE TRIGGER IF NOT EXISTS answer_records_mds_update
AFTER UPDATE ON answer_records
BEGIN
  UPDATE module_daily_stats
  SET answered = answered - 1,
      correct = correct - OLD.is_correct,
      time_count = time_count - (CASE WHEN OLD.time_spent_seconds IS NOT NULL THEN 1 ELSE 0 END),
      sum_time = sum_time - COALESCE(OLD.time_spent_seconds, 0),
      sum_sq = sum_sq - COALESCE(OLD.time_spent_seconds, 0) * COALESCE(OLD.time_spent_seconds, 0)
  WHERE OLD.is_correct IS NOT NULL
    AND day = strftime('%Y-%m-%d', OLD.answered_at / 1000, 'unixepoch', 'localtime')
    AND module = (SELECT q.module FROM questions q WHERE q.id = OLD.question_id);
  DELETE FROM module_daily_stats
  WHERE OLD.is_correct IS NOT NULL
    AND answered <= 0
    AND day = strftime('%Y-%m-%d', OLD.answered_at / 1000, 'unixepoch', 'localtime')
    AND module = (SELECT q.module FROM questions q WHERE q.id = OLD.question_id);
  INSERT OR IGNORE INTO module_daily_stats (day, module, answered, correct, time_count, sum_time, sum_sq)
  SELECT strftime('%Y-%m-%d', NEW.answered_at / 1000, 'unixepoch', 'localtime'), q.module, 0, 0, 0, 0, 0
  FROM questions q
  WHERE q.id = NEW.question_id AND NEW.is_correct IS NOT NULL;
  UPDATE module_daily_stats
  SET answered = answered + 1,
      correct = correct + NEW.is_correct,
      time_count = time_count + (CASE WHEN NEW.time_spent_seconds IS NOT NULL THEN 1 ELSE 0 END),
      sum_time = sum_time + COALESCE(NEW.time_spent_seconds, 0),
      sum_sq = sum_sq + COALESCE(NEW.time_spent_seconds, 0) * COALESCE(NEW.time_spent_seconds, 0)
  WHERE NEW.is_correct IS NOT NULL
    AND day = strftime('%Y-%m-%d', NEW.answered_at / 1000, 'unixepoch', 'localtime')
    AND module = (SELECT q.module FROM questions q WHERE q.id = NEW.question_id);
END;

CREATE TRIGGER IF NOT EXISTS answer_records_mds_delete
AFTER DELETE ON answer_records
WHEN OLD.is_correct IS NOT NULL
BEGIN
  UPDATE module_daily_stats
  SET answered = answered - 1,
      correct = correct - OLD.is_correct,
      time_count = time_count - (CASE WHEN OLD.time_spent_seconds IS NOT NULL THEN 1 ELSE 0 END),
      sum_time = sum_time - COALESCE(OLD.time_spent_seconds, 0),
      sum_sq = sum_sq - COALESCE(OLD.time_spent_seconds, 0) * COALESCE(OLD.time_spent_seconds, 0)
  WHERE day = strftime('%Y-%m-%d', OLD.answered_at / 1000, 'unixepoch', 'localtime')
    AND module = (SELECT q.module FROM questions q WHERE q.id = OLD.question_id);
  DELETE FROM module_daily_stats
  WHERE answered <= 0
    AND day = strftime('%Y-%m-%d', OLD.answered_at / 1000, 'unixepoch', 'localtime')
    AND module = (SELECT q.module FROM questions q WHERE q.id = OLD.question_id);
END;

CREATE TRIGGER IF NOT EXISTS questions_mds_delete
BEFORE DELETE ON questions
BEGIN
  UPDATE module_daily_stats
  SET answered = answered - (
        SELECT COUNT(*) FROM answer_records ar
        WHERE ar.question_id = OLD.id AND ar.is_correct IS NOT NULL
          AND strftime('%Y-%m-%d', ar.answered_at / 1000, 'unixepoch', 'localtime') = module_daily_stats.day
      ),
      correct = correct - (
        SELECT COALESCE(SUM(ar.is_correct), 0) FROM answer_records ar
        WHERE ar.question_id = OLD.id AND ar.is_correct IS NOT NULL
          AND strftime('%Y-%m-%d', ar.answered_at / 1000, 'unixepoch', 'localtime') = module_daily_stats.day
      ),
      time_count = time_count - (
        SELECT COUNT(ar.time_spent_seconds) FROM answer_records ar
        WHERE ar.question_id = OLD.id AND ar.is_correct IS NOT NULL
          AND strftime('%Y-%m-%d', ar.answered_at / 1000, 'unixepoch', 'localtime') = module_daily_stats.day
      ),
      sum_time = sum_time - (
        SELECT COALESCE(SUM(ar.time_spent_seconds), 0) FROM answer_records ar
        WHERE ar.question_id = OLD.id AND ar.is_correct IS NOT NULL
          AND strftime('%Y-%m-%d', ar.answered_at / 1000, 'unixepoch', 'localtime') = module_daily_stats.day
      ),
      sum_sq = sum_sq - (
        SELECT COALESCE(SUM(ar.time_spent_seconds * ar.time_spent_seconds), 0) FROM answer_records ar
        WHERE ar.question_id = OLD.id AND ar.is_correct IS NOT NULL
          AND strftime('%Y-%m-%d', ar.answered_at / 1000, 'unixepoch', 'localtime') = module_daily_stats.day
      )
  WHERE module = OLD.module
    AND EXISTS (
      SELECT 1 FROM answer_records ar
      WHERE ar.question_id = OLD.id AND ar.is_correct IS NOT NULL
        AND strftime('%Y-%m-%d', ar.answered_at / 1000, 'unixepoch', 'localtime') = module_daily_stats.day
    );
  DELETE FROM module_daily_stats WHERE module = OLD.module AND answered <= 0;
END;

CREATE TRIGGER IF NOT EXISTS questions_mds_module_update
AFTER UPDATE OF module ON questions
WHEN OLD.module <> NEW.module
BEGIN
  INSERT OR IGNORE INTO module_daily_stats (day, module, answered, correct, time_count, sum_time, sum_sq)
  SELECT strftime('%Y-%m-%d', ar.answered_at / 1000, 'unixepoch', 'localtime'), NEW.module, 0, 0, 0, 0, 0
  FROM answer_records ar
  WHERE ar.question_id = NEW.id AND ar.is_correct IS NOT NULL
  GROUP BY 1;
  UPDATE module_daily_stats
  SET answered = answered + (
        SELECT COUNT(*) FROM answer_records ar
        WHERE ar.question_id = NEW.id AND ar.is_correct IS NOT NULL
          AND strftime('%Y-%m-%d', ar.answered_at / 1000, 'unixepoch', 'localtime') = module_daily_stats.day
      ),
      correct = correct + (
        SELECT COALESCE(SUM(ar.is_correct), 0) FROM answer_records ar
        WHERE ar.question_id = NEW.id AND ar.is_correct IS NOT NULL
          AND strftime('%Y-%m-%d', ar.answered_at / 1000, 'unixepoch', 'localtime') = module_daily_stats.day
      ),
      time_count = time_count + (
        SELECT COUNT(ar.time_spent_seconds) FROM answer_records ar
        WHERE ar.question_id = NEW.id AND ar.is_correct IS NOT NULL
          AND strftime('%Y-%m-%d', ar.answered_at / 1000, 'unixepoch', 'localtime') = module_daily_stats.day
      ),
      sum_time = sum_time + (
        SELECT COALESCE(SUM(ar.time_spent_seconds), 0) FROM answer_records ar
        WHERE ar.question_id = NEW.id AND ar.is_correct IS NOT NULL
          AND strftime('%Y-%m-%d', ar.answered_at / 1000, 'unixepoch', 'localtime') = module_daily_stats.day
      ),
      sum_sq = sum_sq + (
        SELECT COALESCE(SUM(ar.time_spent_seconds * ar.time_spent_seconds), 0) FROM answer_records ar
        WHERE ar.question_id = NEW.id AND ar.is_correct IS NOT NULL
          AND strftime('%Y-%m-%d', ar.answered_at / 1000, 'unixepoch', 'localtime') = module_daily_stats.day
      )
  WHERE module = NEW.module
    AND EXISTS (
      SELECT 1 FROM answer_records ar
      WHERE ar.question_id = NEW.id AND ar.is_correct IS NOT NULL
        AND strftime('%Y-%m-%d', ar.answered_at / 1000, 'unixepoch', 'localtime') = module_daily_stats.day
    );
  UPDATE module_daily_stats
  SET answered = answered - (
        SELECT COUNT(*) FROM answer_records ar
        WHERE ar.question_id = NEW.id AND ar.is_correct IS NOT NULL
          AND strftime('%Y-%m-%d', ar.answered_at / 1000, 'unixepoch', 'localtime') = module_daily_stats.day
      ),
      correct = correct - (
        SELECT COALESCE(SUM(ar.is_correct), 0) FROM answer_records ar
        WHERE ar.question_id = NEW.id AND ar.is_correct IS NOT NULL
          AND strftime('%Y-%m-%d', ar.answered_at / 1000, 'unixepoch', 'localtime') = module_daily_stats.day
      ),
      time_count = time_count - (
        SELECT COUNT(ar.time_spent_seconds) FROM answer_records ar
        WHERE ar.question_id = NEW.id AND ar.is_correct IS NOT NULL
          AND strftime('%Y-%m-%d', ar.answered_at / 1000, 'unixepoch', 'localtime') = module_daily_stats.day
      ),
      sum_time = sum_time - (
        SELECT COALESCE(SUM(ar.time_spent_seconds), 0) FROM answer_records ar
        WHERE ar.question_id = NEW.id AND ar.is_correct IS NOT NULL
          AND strftime('%Y-%m-%d', ar.answered_at / 1000, 'unixepoch', 'localtime') = module_daily_stats.day
      ),
      sum_sq = sum_sq - (
        SELECT COALESCE(SUM(ar.time_spent_seconds * ar.time_spent_seconds), 0) FROM answer_records ar
        WHERE ar.question_id = NEW.id AND ar.is_correct IS NOT NULL
          AND strftime('%Y-%m-%d', ar.answered_at / 1000, 'unixepoch', 'localtime') = module_daily_stats.day
      )
  WHERE module = OLD.module
    AND EXISTS (
      SELECT 1 FROM answer_records ar
      WHERE ar.question_id = NEW.id AND ar.is_correct IS NOT NULL
        AND strftime('%Y-%m-%d', ar.answered_at / 1000, 'unixepoch', 'localtime') = module_daily_stats.day
    );
  DELETE FROM module_daily_stats WHERE module = OLD.module AND answered <= 0;
END;
`;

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
  external_id TEXT,
  region TEXT NOT NULL DEFAULT '',
  has_images INTEGER NOT NULL DEFAULT 0,
  image_count INTEGER NOT NULL DEFAULT 0,
  cognitive_level TEXT,
  material TEXT,
  group_id TEXT,
  fingerprint TEXT NOT NULL,
  import_batch_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS questions_fingerprint_uq ON questions (fingerprint);
CREATE INDEX IF NOT EXISTS questions_module_sub_diff_idx ON questions (module, sub_module, difficulty);
CREATE INDEX IF NOT EXISTS questions_source_idx ON questions (source);
CREATE INDEX IF NOT EXISTS questions_year_idx ON questions (year);
CREATE INDEX IF NOT EXISTS questions_group_idx ON questions (group_id);
CREATE INDEX IF NOT EXISTS questions_created_idx ON questions (created_at);

CREATE TABLE IF NOT EXISTS papers (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  year INTEGER,
  region TEXT NOT NULL DEFAULT '',
  exam_type TEXT NOT NULL DEFAULT '',
  variant TEXT NOT NULL DEFAULT '',
  difficulty REAL NOT NULL DEFAULT 0,
  question_count INTEGER NOT NULL DEFAULT 0,
  image_question_count INTEGER NOT NULL DEFAULT 0,
  chapters TEXT,
  pdf_file TEXT,
  source_url TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS papers_source_uq ON papers (source);
CREATE INDEX IF NOT EXISTS papers_year_idx ON papers (year);
CREATE INDEX IF NOT EXISTS papers_region_idx ON papers (region);

CREATE TABLE IF NOT EXISTS paper_questions (
  paper_id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
  question_id TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  section_index INTEGER NOT NULL DEFAULT 0,
  question_number INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (paper_id, question_id)
);
CREATE INDEX IF NOT EXISTS paper_questions_question_idx ON paper_questions (question_id);
CREATE INDEX IF NOT EXISTS paper_questions_order_idx ON paper_questions (paper_id, section_index, question_number);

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
  duration_seconds INTEGER,
  study_mode INTEGER NOT NULL DEFAULT 0,
  grading_mode TEXT NOT NULL DEFAULT 'immediate',
  last_active_at INTEGER,
  paused_total_ms INTEGER NOT NULL DEFAULT 0,
  paused_at INTEGER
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
  answered_at INTEGER NOT NULL,
  graded_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS answer_records_session_question_uq ON answer_records (session_id, question_id);
CREATE INDEX IF NOT EXISTS answer_records_session_idx ON answer_records (session_id);
CREATE INDEX IF NOT EXISTS answer_records_question_correct_idx ON answer_records (question_id, is_correct);
CREATE INDEX IF NOT EXISTS answer_records_answered_at_idx ON answer_records (answered_at);
CREATE INDEX IF NOT EXISTS answer_records_error_reason_idx ON answer_records (is_correct, error_reason_tag);
CREATE INDEX IF NOT EXISTS answer_records_favorite_idx ON answer_records (marked_favorite);

CREATE TABLE IF NOT EXISTS data_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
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

CREATE TABLE IF NOT EXISTS study_goals (
  id TEXT PRIMARY KEY,
  target_score INTEGER NOT NULL DEFAULT 70,
  module_targets TEXT NOT NULL DEFAULT '{}',
  exam_date INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS stats_snapshots (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  score_estimate INTEGER NOT NULL DEFAULT 0,
  total_answers INTEGER NOT NULL DEFAULT 0,
  total_correct INTEGER NOT NULL DEFAULT 0,
  session_id TEXT,
  session_score INTEGER,
  module_vector TEXT NOT NULL DEFAULT '{}',
  captured_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS stats_snapshots_captured_idx ON stats_snapshots (captured_at);
CREATE INDEX IF NOT EXISTS stats_snapshots_kind_idx ON stats_snapshots (kind, captured_at);

CREATE TABLE IF NOT EXISTS import_batches (
  id TEXT PRIMARY KEY,
  source_file TEXT NOT NULL DEFAULT '',
  strategy TEXT NOT NULL,
  format TEXT NOT NULL DEFAULT 'json',
  total_rows INTEGER NOT NULL DEFAULT 0,
  imported INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  overwritten INTEGER NOT NULL DEFAULT 0,
  kept INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS import_batches_started_idx ON import_batches (started_at);

CREATE TABLE IF NOT EXISTS question_latest_outcome (
  question_id TEXT PRIMARY KEY,
  is_correct INTEGER,
  answered_at INTEGER NOT NULL,
  answered_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS question_latest_outcome_correct_idx ON question_latest_outcome (is_correct, answered_at);
CREATE INDEX IF NOT EXISTS question_latest_outcome_answered_idx ON question_latest_outcome (answered_at);

CREATE TABLE IF NOT EXISTS question_latest_flags (
  question_id TEXT PRIMARY KEY REFERENCES questions(id) ON DELETE CASCADE,
  marked_favorite INTEGER NOT NULL DEFAULT 0,
  marked_uncertain INTEGER NOT NULL DEFAULT 0,
  favorite_at INTEGER,
  uncertain_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS question_latest_flags_favorite_idx ON question_latest_flags (marked_favorite, favorite_at);
CREATE INDEX IF NOT EXISTS question_latest_flags_uncertain_idx ON question_latest_flags (marked_uncertain, uncertain_at);

CREATE TABLE IF NOT EXISTS wrong_book_overrides (
  question_id TEXT PRIMARY KEY REFERENCES questions(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('kept', 'removed')),
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS wrong_book_overrides_state_idx ON wrong_book_overrides (state, updated_at);

CREATE TABLE IF NOT EXISTS source_question_index (
  external_id TEXT PRIMARY KEY,
  subject TEXT NOT NULL DEFAULT 'xingce',
  paper_id INTEGER NOT NULL,
  paper_source TEXT NOT NULL DEFAULT '',
  json_path TEXT NOT NULL,
  question_index INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS source_question_index_paper_idx ON source_question_index (paper_id);

CREATE TABLE IF NOT EXISTS question_repair_logs (
  id TEXT PRIMARY KEY,
  question_id TEXT NOT NULL,
  external_id TEXT,
  field TEXT NOT NULL,
  before_value TEXT,
  after_value TEXT,
  source_file TEXT,
  status TEXT NOT NULL DEFAULT 'repaired',
  message TEXT,
  repaired_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS question_repair_logs_question_idx ON question_repair_logs (question_id, repaired_at);
CREATE INDEX IF NOT EXISTS question_repair_logs_time_idx ON question_repair_logs (repaired_at);
${MODULE_DAILY_STATS_DDL}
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
  // 以本模块所在目录向上找 app 根，不依赖 process.cwd()；从仓库根以外启动纯 Node
  // 脚本 / 单测时也能找到 Node ABI 副本。
  let dir = __dirname;
  for (let i = 0; i < 8; i += 1) {
    const nodeCopy = path.join(
      dir,
      'node_modules',
      'better-sqlite3',
      'build',
      'Release',
      'node',
      'better_sqlite3.node'
    );
    if (existsSync(nodeCopy)) return nodeCopy;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

function resolveDbPath(): string {
  const override = process.env['GONGKAO_DB_PATH'];
  if (override !== undefined && override.length > 0) {
    return override;
  }
  return path.join(app.getPath('userData'), 'gongkao.db');
}

/** 只解析数据库路径、不打开连接（恢复流程在数据库损坏时也要知道文件位置） */
export function resolveDatabasePath(): string {
  return resolveDbPath();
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
    // P2-57：自愈对账 —— notes 行数与 notes_fts 行数不一致（旧版非事务写入中途崩溃）时全量重建
    const noteCount = (raw.prepare('SELECT COUNT(*) AS c FROM notes').get() as { c: number }).c;
    const ftsCount = (raw.prepare('SELECT COUNT(*) AS c FROM notes_fts').get() as { c: number }).c;
    if (noteCount !== ftsCount) {
      console.warn(`[db] notes_fts 行数不一致（notes=${noteCount}, fts=${ftsCount}），正在重建索引`);
      rebuildNoteFts(raw);
    }
    return true;
  } catch (error) {
    // FTS5 / trigram 不可用：降级为 LIKE 搜索，不影响其他功能
    console.warn('[db] FTS5 unavailable, notes search falls back to LIKE:', error);
    return false;
  }
}

/**
 * 数据库迁移框架（v4 起为通用版本）。
 *
 * 历史沿革：v1–v3 只有「列级补列」，无法表达建表 / 数据迁移 / 重建索引。
 * 现升级为 **按 user_version 顺序执行的版本迁移**，每个迁移是幂等的 up()：
 * - 列级补列仍走 COLUMN_MIGRATIONS（幂等，独立于版本号，老库新库都能补）；
 * - 结构性变更（建表 + 回填数据 + 重建索引）登记在 MIGRATIONS，按 version 递增执行；
 * - 执行前记录 user_version，成功后才推进，失败会抛出并保持原版本（下次启动重试）。
 */
export const SCHEMA_VERSION = 16;
const COLUMN_MIGRATIONS: Array<{ table: string; column: string; ddl: string }> = [
  // 登记格式（发布后加列时追加，勿删历史条目）：
  // v2 -> v3：导入批次关联（老库补列，新导入的题目可追溯到批次）
  { table: 'questions', column: 'import_batch_id', ddl: 'ALTER TABLE questions ADD COLUMN import_batch_id TEXT' },
  // v4 -> v5：背题模式标记（老库补列，默认 0 = 做题模式）
  { table: 'practice_sessions', column: 'study_mode', ddl: 'ALTER TABLE practice_sessions ADD COLUMN study_mode INTEGER NOT NULL DEFAULT 0' },
  // v5 -> v6：题目图片属性（图片与题型正交，任何题型都可能有图）
  { table: 'questions', column: 'has_images', ddl: 'ALTER TABLE questions ADD COLUMN has_images INTEGER NOT NULL DEFAULT 0' },
  { table: 'questions', column: 'image_count', ddl: 'ALTER TABLE questions ADD COLUMN image_count INTEGER NOT NULL DEFAULT 0' },
  // v6 -> v7：题目唯一来源 id（回源修复）与地区（专题筛选）
  { table: 'questions', column: 'external_id', ddl: 'ALTER TABLE questions ADD COLUMN external_id TEXT' },
  { table: 'questions', column: 'region', ddl: "ALTER TABLE questions ADD COLUMN region TEXT NOT NULL DEFAULT ''" },
  // v9 -> v10：真题卷交卷后统一判分（grading_mode）与判分定稿标记（graded_at）
  { table: 'practice_sessions', column: 'grading_mode', ddl: "ALTER TABLE practice_sessions ADD COLUMN grading_mode TEXT NOT NULL DEFAULT 'immediate'" },
  { table: 'answer_records', column: 'graded_at', ddl: 'ALTER TABLE answer_records ADD COLUMN graded_at INTEGER' },
  // v10 -> v11：最近活动时间（恢复未完成会话时排除离线墙钟时间）
  { table: 'practice_sessions', column: 'last_active_at', ddl: 'ALTER TABLE practice_sessions ADD COLUMN last_active_at INTEGER' },
  // v11 -> v12：暂停状态持久化（离开做题页/重开应用后仍能恢复暂停与累计时长）
  { table: 'practice_sessions', column: 'paused_total_ms', ddl: 'ALTER TABLE practice_sessions ADD COLUMN paused_total_ms INTEGER NOT NULL DEFAULT 0' },
  { table: 'practice_sessions', column: 'paused_at', ddl: 'ALTER TABLE practice_sessions ADD COLUMN paused_at INTEGER' },
  // v14 -> v15：源题库索引区分行测/申论（申论 external_id 带 shenlun- 前缀，json_path 相对申论根）
  { table: 'source_question_index', column: 'subject', ddl: "ALTER TABLE source_question_index ADD COLUMN subject TEXT NOT NULL DEFAULT 'xingce'" }
];

interface Migration {
  version: number;
  description: string;
  up: (raw: Database.Database) => void;
}

/** 「每题最近一次作答」物化表：替代各处 ROW_NUMBER() 窗口扫描（O(log n) 取代全表扫描） */
const QUESTION_LATEST_OUTCOME_DDL = `
CREATE TABLE IF NOT EXISTS question_latest_outcome (
  question_id TEXT PRIMARY KEY,
  is_correct INTEGER,
  answered_at INTEGER NOT NULL,
  answered_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS question_latest_outcome_correct_idx ON question_latest_outcome (is_correct, answered_at);
CREATE INDEX IF NOT EXISTS question_latest_outcome_answered_idx ON question_latest_outcome (answered_at);
`;

const QUESTION_LATEST_FLAGS_DDL = `
CREATE TABLE IF NOT EXISTS question_latest_flags (
  question_id TEXT PRIMARY KEY REFERENCES questions(id) ON DELETE CASCADE,
  marked_favorite INTEGER NOT NULL DEFAULT 0,
  marked_uncertain INTEGER NOT NULL DEFAULT 0,
  favorite_at INTEGER,
  uncertain_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS question_latest_flags_favorite_idx ON question_latest_flags (marked_favorite, favorite_at);
CREATE INDEX IF NOT EXISTS question_latest_flags_uncertain_idx ON question_latest_flags (marked_uncertain, uncertain_at);
`;

const WRONG_BOOK_OVERRIDES_DDL = `
CREATE TABLE IF NOT EXISTS wrong_book_overrides (
  question_id TEXT PRIMARY KEY REFERENCES questions(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('kept', 'removed')),
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS wrong_book_overrides_state_idx ON wrong_book_overrides (state, updated_at);
`;

/**
 * 版本迁移表（按 version 升序执行；新增迁移追加到末尾并提升 SCHEMA_VERSION）。
 * 每个 up() 必须幂等——迁移失败或并发启动时可重跑。
 */
const MIGRATIONS: readonly Migration[] = [
  {
    version: 14,
    description: '移除背题模式：历史 study_mode 场次统一转为普通做题',
    up: (raw) => {
      raw.exec('UPDATE practice_sessions SET study_mode = 0 WHERE study_mode <> 0');
    }
  },
  {
    version: 13,
    description: '错题本逐题保留/移出覆盖表',
    up: (raw) => {
      raw.exec(WRONG_BOOK_OVERRIDES_DDL);
    }
  },
  {
    version: 11,
    description: '练习会话最近活动时间：恢复未完成会话时排除离线墙钟时间',
    up: (raw) => {
      raw.exec(`
        UPDATE practice_sessions
        SET last_active_at = COALESCE(finished_at, started_at)
        WHERE last_active_at IS NULL
      `);
    }
  },
  {
    version: 4,
    description: '新增 question_latest_outcome 物化表并从 answer_records 回填',
    up: (raw) => {
      raw.exec(QUESTION_LATEST_OUTCOME_DDL);
      // 回填：每题取「有作答内容」记录中 answered_at 最新的一条（P2-26：这里用的是迁移当时的
      // RAW 谓词「is_correct 非空或答案非空」，不是 ATTEMPTED_SQL=graded_at；升序迁移保证
      // v10 随后会用 graded_at 口径整体重建物化表，最终态恒为 GRADED_SQL）。
      raw.exec(`
        INSERT INTO question_latest_outcome (question_id, is_correct, answered_at, answered_count)
        SELECT question_id, is_correct, answered_at, cnt FROM (
          SELECT ar.question_id AS question_id,
                 ar.is_correct AS is_correct,
                 ar.answered_at AS answered_at,
                 ROW_NUMBER() OVER (PARTITION BY ar.question_id ORDER BY ar.answered_at DESC, ar.id DESC) AS rn,
                 COUNT(*) OVER (PARTITION BY ar.question_id) AS cnt
          FROM answer_records ar
          WHERE ar.question_id IN (SELECT id FROM questions)
            AND (ar.is_correct IS NOT NULL OR (ar.user_answer IS NOT NULL AND length(trim(ar.user_answer)) > 2))
        )
        WHERE rn = 1
        ON CONFLICT(question_id) DO UPDATE SET
          is_correct = excluded.is_correct,
          answered_at = excluded.answered_at,
          answered_count = excluded.answered_count
      `);
    }
  },
  {
    version: 6,
    description: '新增 papers/paper_questions 与题目图片属性（has_images/image_count）',
    up: (raw) => {
      raw.exec(`
        CREATE TABLE IF NOT EXISTS papers (
          id TEXT PRIMARY KEY,
          source TEXT NOT NULL,
          year INTEGER,
          region TEXT NOT NULL DEFAULT '',
          exam_type TEXT NOT NULL DEFAULT '',
          variant TEXT NOT NULL DEFAULT '',
          difficulty REAL NOT NULL DEFAULT 0,
          question_count INTEGER NOT NULL DEFAULT 0,
          image_question_count INTEGER NOT NULL DEFAULT 0,
          chapters TEXT,
          pdf_file TEXT,
          source_url TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS papers_source_uq ON papers (source);
        CREATE INDEX IF NOT EXISTS papers_year_idx ON papers (year);
        CREATE INDEX IF NOT EXISTS papers_region_idx ON papers (region);

        CREATE TABLE IF NOT EXISTS paper_questions (
          paper_id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
          question_id TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
          section_index INTEGER NOT NULL DEFAULT 0,
          question_number INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (paper_id, question_id)
        );
        CREATE INDEX IF NOT EXISTS paper_questions_question_idx ON paper_questions (question_id);
        CREATE INDEX IF NOT EXISTS paper_questions_order_idx ON paper_questions (paper_id, section_index, question_number);
        CREATE INDEX IF NOT EXISTS questions_has_images_idx ON questions (has_images, module);
      `);

      // 旧库回填：按题干/选项/材料/解析中已内嵌的 data:image 引用数量计算。
      // 只统计 data URI（导入器与编辑器都保证图片已内嵌），避免把普通文本里的 "img" 误算成图片。
      const rows = raw
        .prepare('SELECT id, stem, options, material, explanation FROM questions')
        .all() as Array<{
        id: string;
        stem: string | null;
        options: string | null;
        material: string | null;
        explanation: string | null;
      }>;
      const update = raw.prepare('UPDATE questions SET has_images = ?, image_count = ? WHERE id = ?');
      for (const row of rows) {
        const text = [row.stem, row.options, row.material, row.explanation]
          .filter((part): part is string => typeof part === 'string' && part.length > 0)
          .join('\n');
        const imageCount = (text.match(/data:image\//g) ?? []).length;
        update.run(imageCount > 0 ? 1 : 0, imageCount, row.id);
      }

      // 旧内容包的 source 是粉笔原始标题（含「网友回忆版」）。只清洗展示名，不删题、不动作答/笔记。
      const legacySources = raw
        .prepare(
          `SELECT id, source FROM questions
           WHERE source LIKE '%国家公务员录用考试《行测》题%'`
        )
        .all() as Array<{ id: string; source: string }>;
      const updateSource = raw.prepare('UPDATE questions SET source = ? WHERE id = ?');
      for (const row of legacySources) {
        const yearMatch = /^(\d{4})年/.exec(row.source);
        if (yearMatch === null) continue;
        const variant = row.source.includes('行政执法卷')
          ? '行政执法卷'
          : row.source.includes('地市级')
            ? '地市级'
            : row.source.includes('副省级')
              ? '副省级'
              : row.source.includes('省部级')
                ? '省部级'
                : '';
        updateSource.run(
          `${yearMatch[1]} 国考${variant === '' ? ' 行测' : ` ${variant}`}`,
          row.id
        );
      }
    }
  },
  {
    version: 7,
    description: '新增源题库索引/回源修复日志，回填题目地区',
    up: (raw) => {
      raw.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS questions_external_id_uq ON questions (external_id);
        CREATE INDEX IF NOT EXISTS questions_region_idx ON questions (region);

        CREATE TABLE IF NOT EXISTS source_question_index (
          external_id TEXT PRIMARY KEY,
          paper_id INTEGER NOT NULL,
          paper_source TEXT NOT NULL DEFAULT '',
          json_path TEXT NOT NULL,
          question_index INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS source_question_index_paper_idx ON source_question_index (paper_id);

        CREATE TABLE IF NOT EXISTS question_repair_logs (
          id TEXT PRIMARY KEY,
          question_id TEXT NOT NULL,
          external_id TEXT,
          field TEXT NOT NULL,
          before_value TEXT,
          after_value TEXT,
          source_file TEXT,
          status TEXT NOT NULL DEFAULT 'repaired',
          message TEXT,
          repaired_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS question_repair_logs_question_idx ON question_repair_logs (question_id, repaired_at);
        CREATE INDEX IF NOT EXISTS question_repair_logs_time_idx ON question_repair_logs (repaired_at);
      `);

      // 地区回填：同一题可能属于多套卷，取第一条有地区的试卷归属。
      raw.exec(`
        UPDATE questions
        SET region = COALESCE((
          SELECT p.region FROM paper_questions pq
          JOIN papers p ON p.id = pq.paper_id
          WHERE pq.question_id = questions.id AND p.region != ''
          LIMIT 1
        ), '')
        WHERE region = '' OR region IS NULL
      `);
    }
  },
  {
    version: 8,
    description: '新增每题全局收藏/存疑状态表并兼容回填历史标记',
    up: (raw) => {
      raw.exec(QUESTION_LATEST_FLAGS_DDL);
      raw.exec(`CREATE INDEX IF NOT EXISTS questions_import_batch_idx ON questions (import_batch_id)`);
      // 旧版本只有「每条作答记录上的标志」，且新会话默认 false 并不是用户显式取消收藏。
      // 因此升级回填按历史 MAX 保留「曾标记过」，避免旧收藏在升级后无声消失；
      // 升级后的取消收藏由 favoriteChanged/uncertainChanged 显式更新全局状态。
      raw.exec(`
        INSERT INTO question_latest_flags
          (question_id, marked_favorite, marked_uncertain, favorite_at, uncertain_at, updated_at)
        SELECT ar.question_id,
               MAX(CASE WHEN ar.marked_favorite = 1 THEN 1 ELSE 0 END),
               MAX(CASE WHEN ar.marked_uncertain = 1 THEN 1 ELSE 0 END),
               MAX(CASE WHEN ar.marked_favorite = 1 THEN ar.answered_at END),
               MAX(CASE WHEN ar.marked_uncertain = 1 THEN ar.answered_at END),
               MAX(ar.answered_at)
        FROM answer_records ar
        JOIN questions q ON q.id = ar.question_id
        GROUP BY ar.question_id
        ON CONFLICT(question_id) DO UPDATE SET
          marked_favorite = excluded.marked_favorite,
          marked_uncertain = excluded.marked_uncertain,
          favorite_at = excluded.favorite_at,
          uncertain_at = excluded.uncertain_at,
          updated_at = excluded.updated_at
      `);
      // P2-26：v8 重建用的是 RAW 谓词（有作答内容即算），随后 v10 会按 graded_at 口径再次重建；
      // 迁移按 version 升序固定执行，因此最终物化表口径恒为 ATTEMPTED_SQL(=GRADED_SQL)。
      raw.exec(`DELETE FROM question_latest_outcome`);
      raw.exec(`
        INSERT INTO question_latest_outcome (question_id, is_correct, answered_at, answered_count)
        SELECT question_id, is_correct, answered_at, cnt FROM (
          SELECT ar.question_id AS question_id,
                 ar.is_correct AS is_correct,
                 ar.answered_at AS answered_at,
                 ROW_NUMBER() OVER (PARTITION BY ar.question_id ORDER BY ar.answered_at DESC, ar.id DESC) AS rn,
                 COUNT(*) OVER (PARTITION BY ar.question_id) AS cnt
          FROM answer_records ar
          WHERE ar.question_id IN (SELECT id FROM questions)
            AND (ar.is_correct IS NOT NULL OR (ar.user_answer IS NOT NULL AND length(trim(ar.user_answer)) > 2))
        ) WHERE rn = 1
      `);
    }
  },
  {
    version: 10,
    description: '真题卷延期判分：回填 graded_at 并按已判分口径重建物化表',
    up: (raw) => {
      // 只给「已作答」记录回填 graded_at；仅浏览记录保持 NULL，不进入错题/统计。
      raw.exec(`
        UPDATE answer_records SET graded_at = answered_at
        WHERE graded_at IS NULL
          AND (is_correct IS NOT NULL OR (user_answer IS NOT NULL AND length(trim(user_answer)) > 2));
        CREATE INDEX IF NOT EXISTS answer_records_graded_idx ON answer_records (graded_at);
        CREATE TABLE IF NOT EXISTS data_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      `);
      // 物化表按「已判分」口径重建，未交卷真题卷的原始答案不进入错题本/全局统计。
      raw.exec('DELETE FROM question_latest_outcome');
      raw.exec(`
        INSERT INTO question_latest_outcome (question_id, is_correct, answered_at, answered_count)
        SELECT question_id, is_correct, answered_at, cnt FROM (
          SELECT ar.question_id AS question_id,
                 ar.is_correct AS is_correct,
                 ar.answered_at AS answered_at,
                 ROW_NUMBER() OVER (PARTITION BY ar.question_id ORDER BY ar.answered_at DESC, ar.id DESC) AS rn,
                 COUNT(*) OVER (PARTITION BY ar.question_id) AS cnt
          FROM answer_records ar
          WHERE ar.question_id IN (SELECT id FROM questions)
            AND ar.graded_at IS NOT NULL
        ) WHERE rn = 1
      `);
    }
  },
  {
    version: 9,
    description: '题目笔记按题目去重：保留最新一条并加唯一索引',
    up: (raw) => {
      // 同一道题历史上可能因为旧编辑器/重复点击保存产生多条题目笔记；
      // 保留 updated_at 最新的一条（同时间按 id 倒序），其余删除。
      raw.exec(`
        DELETE FROM notes
        WHERE target_type = 'question'
          AND target_id IS NOT NULL
          AND id NOT IN (
            SELECT id FROM (
              SELECT id,
                     ROW_NUMBER() OVER (
                       PARTITION BY target_id
                       ORDER BY updated_at DESC, id DESC
                     ) AS rn
              FROM notes
              WHERE target_type = 'question' AND target_id IS NOT NULL
            ) WHERE rn = 1
          );
        CREATE UNIQUE INDEX IF NOT EXISTS notes_question_target_uq
          ON notes (target_id)
          WHERE target_type = 'question' AND target_id IS NOT NULL;
      `);
    }
  },
  {
    version: 15,
    description: '源题库索引按 subject 重建（清空被申论裸 id 覆盖污染的旧索引并失效索引标记）',
    up: (raw) => {
      // 旧实现把申论题的裸数字 id 写进 source_question_index：既查不到（questions.external_id 是
      // shenlun- 前缀），又用 INSERT OR REPLACE 覆盖了 13 个与行测撞车 id 的行测行；json_path 还
      // 相对申论根，修复时却按行测根解析。旧行无法区分归属 → 清空并删索引标记，下次
      // ensureSourceIndex / source:refreshIndex 按 subject 重建（行测 + 申论）。
      raw.exec('DELETE FROM source_question_index');
      raw.exec("DELETE FROM app_kv WHERE key IN ('source.index.builtAt', 'source.index.complete')");
    }
  },
  {
    version: 16,
    description: '模块正确率日粒度汇总表 module_daily_stats + 触发器 + 从 answer_records 回填',
    up: (raw) => {
      raw.exec(MODULE_DAILY_STATS_DDL);
      // 幂等重建：迁移重跑/老库升级都从 answer_records 全量回填一次
      raw.exec('DELETE FROM module_daily_stats');
      raw.exec(`
        INSERT INTO module_daily_stats (day, module, answered, correct, time_count, sum_time, sum_sq)
        SELECT strftime('%Y-%m-%d', ar.answered_at / 1000, 'unixepoch', 'localtime') AS day,
               q.module AS module,
               COUNT(*) AS answered,
               SUM(ar.is_correct) AS correct,
               SUM(CASE WHEN ar.time_spent_seconds IS NOT NULL THEN 1 ELSE 0 END) AS time_count,
               COALESCE(SUM(ar.time_spent_seconds), 0) AS sum_time,
               COALESCE(SUM(ar.time_spent_seconds * ar.time_spent_seconds), 0) AS sum_sq
        FROM answer_records ar JOIN questions q ON q.id = ar.question_id
        WHERE ar.is_correct IS NOT NULL
        GROUP BY day, q.module
      `);
    }
  }
];

function migrateColumns(raw: Database.Database): void {
  for (const m of COLUMN_MIGRATIONS) {
    const cols = raw.pragma(`table_info(${m.table})`) as Array<{ name: string }>;
    if (cols.some((c) => c.name === m.column)) continue;
    raw.exec(m.ddl);
    console.log(`[db] 列迁移：${m.table}.${m.column} 已补列`);
  }
}

/**
 * 执行版本迁移：从当前 user_version 依次跑到 SCHEMA_VERSION。
 * 单个迁移失败时不推进版本号并抛出（下次启动重试），避免半迁移状态下继续提供错误数据。
 */
function migrateSchema(raw: Database.Database): void {
  const current = raw.pragma('user_version', { simple: true }) as number;
  if (current >= SCHEMA_VERSION) return;

  for (const migration of [...MIGRATIONS].sort((a, b) => a.version - b.version)) {
    if (migration.version <= current) continue;
    try {
      raw.transaction(() => {
        migration.up(raw);
        raw.pragma(`user_version = ${migration.version}`, { simple: true });
      })();
      console.log(`[db] 迁移 v${migration.version}：${migration.description}`);
    } catch (error) {
      console.error(`[db] 迁移 v${migration.version} 失败，保持原版本 ${current}：`, error);
      throw error;
    }
  }

  // 无对应迁移条目但版本落后（例如只改了 SCHEMA_VERSION）：直接推进，避免每次启动重复检查
  const after = raw.pragma('user_version', { simple: true }) as number;
  if (after < SCHEMA_VERSION) raw.pragma(`user_version = ${SCHEMA_VERSION}`, { simple: true });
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
  try {
    raw.pragma('journal_mode = WAL');
    raw.pragma('foreign_keys = ON');

    raw.exec(BOOTSTRAP_DDL);
    migrateColumns(raw);
    migrateSchema(raw);
    const ftsAvailable = initFts(raw);

    const orm = drizzle(raw, { schema });
    context = { raw, orm, ftsAvailable, dbPath };
    return context;
  } catch (error) {
    // 初始化失败（如损坏的旧库迁移报错）时必须关闭连接：
    // 否则文件句柄泄漏，Windows 上后续恢复/替换数据库文件会因占用而失败。
    raw.close();
    throw error;
  }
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
