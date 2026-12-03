/**
 * services/userDataService.ts — 个人数据覆盖层（JSON 真源 / SQLite 可重建缓存）。
 *
 * 目标（方案 A）：
 * - 桌面 gongkao-xiaojiu/user-data 是个人数据的权威源；
 * - SQLite 只保存运行期状态，可删除后从 user-data 重建；
 * - 每次作答只写 SQLite，不再重写整份试卷 JSON；
 * - 交卷 / 关闭应用时把 SQLite 导出为分域 JSON，并做 manifest + sha256 校验。
 *
 * 说明：gongkao-personal-paper / 错题 / 收藏 / 笔记 / 练习历史 仍保留为
 * 人类可读派生视图；导入器只读 user-data，不读派生视图。
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeSync
} from 'node:fs';
import path from 'node:path';
import type { DbContext } from '@main/db/client';
import { syncNoteFts } from '@main/db/client';
import { queryOne } from '@main/db/sql';
import type { ExamModule, NoteTargetType, QuestionOptions, QuestionType } from '@shared/types';
import { rebuildLatestOutcomes } from './latestOutcome';
import { resolvePersonalDataRoot } from './personalDataService';

const FORMAT = 'gongkao-user-data';
const FORMAT_VERSION = 2;
const DOMAIN_VERSION = 2;
const MANIFEST_FILE = 'manifest.json';
const STAGING_PREFIX = 'user-data.staging-';
const BACKUP_PREFIX = 'user-data.backup-';

/** 新的会话目录格式：sessions/<id>/session.json + questions-*.json + answers-*.json */
const SESSION_META_FORMAT = 'gongkao-user-session-meta';
const SESSION_QUESTIONS_FORMAT = 'gongkao-user-session-questions';
const SESSION_ANSWERS_FORMAT = 'gongkao-user-session-answers';
/** 单个会话题目/答案分片阈值：默认约 1.5MB，单题超大时允许一片只有一题。 */
const SESSION_CHUNK_BYTES = 1.5 * 1024 * 1024;
/** 顶层集合分片阈值：超过 2MB 或 2000 条时写入 <name>/part-*.json。 */
const COLLECTION_SHARD_BYTES = 2 * 1024 * 1024;
const COLLECTION_SHARD_ITEMS = 2000;

interface QuestionKeyRow {
  id: string;
  externalId: string | null;
  fingerprint: string;
  type: QuestionType;
  stem: string;
  options: QuestionOptions | null;
  correctAnswer: string | string[];
  explanation: string;
  module: ExamModule;
  subModule: string;
  difficulty: number;
  source: string;
  year: number | null;
  region: string;
  hasImages: boolean;
  imageCount: number;
  cognitiveLevel: string | null;
  material: string | null;
  groupId: string | null;
  importBatchId: string | null;
  createdAt: number;
  updatedAt: number;
}

interface QuestionSnapshot {
  id: string;
  questionKey: string;
  externalId: string | null;
  fingerprint: string;
  type: QuestionType;
  stem: string;
  options: QuestionOptions | null;
  correctAnswer: string | string[];
  explanation: string;
  module: ExamModule;
  subModule: string;
  difficulty: number;
  source: string;
  year: number | null;
  region: string;
  hasImages: boolean;
  imageCount: number;
  cognitiveLevel: string | null;
  material: string | null;
  groupId: string | null;
  importBatchId: string | null;
  createdAt: number;
  updatedAt: number;
}

interface SessionJson {
  format: 'gongkao-user-session';
  version: number;
  session: {
    id: string;
    mode: string;
    title: string;
    paperConfig: Record<string, unknown> | null;
    questionIds: string[];
    startedAt: number;
    finishedAt: number | null;
    totalQuestions: number;
    answeredCount: number;
    correctCount: number;
    totalTimeSeconds: number;
    durationSeconds: number | null;
    studyMode: boolean;
    gradingMode: 'immediate' | 'deferred';
    lastActiveAt?: number | null;
    pausedTotalMs?: number;
    pausedAt?: number | null;
  };
  paper: Record<string, unknown> | null;
  questions: QuestionSnapshot[];
  answers: Array<{
    recordId: string;
    questionKey: string;
    questionId: string;
    userAnswer: string | string[] | null;
    isCorrect: boolean | null;
    timeSpentSeconds: number;
    errorReasonTag: string | null;
    markedUncertain: boolean;
    markedFavorite: boolean;
    redoCount: number;
    lastRedoAt: number | null;
    answeredAt: number;
    gradedAt: number | null;
  }>;
}

interface ManifestFile {
  sha256: string;
  bytes: number;
  count: number;
}

interface UserDataManifest {
  format: typeof FORMAT;
  formatVersion: number;
  createdAt: number;
  updatedAt: number;
  complete: boolean;
  counts: Record<string, number>;
  files: Record<string, ManifestFile>;
}

export interface UserDataExportReport {
  root: string;
  manifestPath: string;
  counts: Record<string, number>;
  files: number;
  bytes: number;
  /** 本次导出前的完整快照目录（成功导出后保留，便于灾难恢复） */
  backupPath: string | null;
}

export interface UserDataExportOptions {
  /** 明确允许用空数据库导出（仅首次安装/用户确认清空时使用）。 */
  allowEmpty?: boolean;
}

/** 增量导出提示：只重写指定场次/集合，避免每题全量重写。 */
export interface UserDataDirtyHint {
  sessions?: readonly string[];
  deletedSessions?: readonly string[];
  collections?: readonly UserDataCollection[];
  /** 数据库结构/大量数据变化时退回全量导出。 */
  all?: boolean;
}

export type UserDataCollection =
  | 'notes'
  | 'flags'
  | 'settings'
  | 'goals'
  | 'drills'
  | 'essay-drafts'
  | 'stats-snapshots'
  | 'ai-analyses'
  | 'import-batches'
  | 'questions'
  | 'tags'
  | 'wrong-book-overrides';

export type UserDataReadyAction = 'none' | 'imported' | 'exported' | 'failed' | 'conflict';

export interface UserDataReadyResult {
  action: UserDataReadyAction;
  detail?: string;
}

export interface UserDataImportReport {
  root: string;
  sessions: number;
  answers: number;
  notes: number;
  flags: number;
}

function rootDir(): string {
  return path.join(resolvePersonalDataRoot(), 'user-data');
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
}

/** 所有从 JSON 读到的相对路径都必须落在指定根目录内，防止 ../ 或绝对路径越界。 */
function resolveInside(root: string, candidate: string, label: string): string {
  const base = path.resolve(root);
  const resolved = path.resolve(base, candidate);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    throw new Error(`${label}路径越界：${candidate}`);
  }
  return resolved;
}

function hasAnyExistingUserData(root: string): boolean {
  if (existsSync(path.join(root, 'flags.json'))) return true;
  if (existsSync(path.join(root, 'flags'))) return true;
  if (existsSync(path.join(root, 'settings.json'))) return true;
  for (const dirName of ['notes', 'questions']) {
    const dir = path.join(root, dirName);
    if (!existsSync(dir)) continue;
    try {
      if (readdirSync(dir).length > 0) return true;
    } catch {
      return true;
    }
  }
  return countSessionJsonFiles(root) > 0;
}

function countSessionJsonFiles(root: string): number {
  const dir = path.join(root, 'sessions');
  if (!existsSync(dir)) return 0;
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((entry) => {
      if (entry.isFile()) return entry.name.endsWith('.json') && entry.name !== 'index.json';
      if (entry.isDirectory()) return existsSync(path.join(dir, entry.name, 'session.json'));
      return false;
    }).length;
  } catch {
    return 0;
  }
}

/**
 * 崩溃窗口恢复：导出采用「staging -> 替换 root」的目录级切换。
 * 如果进程在两次 rename 之间退出，root 可能暂时不存在；此时优先取最新的
 * 通过校验的 backup/staging 目录恢复，绝不直接创建空目录。
 */
function recoverUserDataRoot(root: string): void {
  if (existsSync(root)) {
    try {
      if (readdirSync(root).length > 0) return;
      rmdirSync(root);
    } catch {
      return;
    }
  }
  const parent = path.dirname(root);
  if (!existsSync(parent)) return;
  let candidates: string[] = [];
  try {
    candidates = readdirSync(parent)
      .filter((name) => name.startsWith(STAGING_PREFIX) || name.startsWith(BACKUP_PREFIX))
      .map((name) => path.join(parent, name))
      .sort((a, b) => {
        try {
          return statSync(b).mtimeMs - statSync(a).mtimeMs;
        } catch {
          return 0;
        }
      });
  } catch {
    return;
  }
  for (const candidate of candidates) {
    if (!existsSync(path.join(candidate, MANIFEST_FILE))) continue;
    const verification = verifyUserDataExport(candidate);
    if (!verification.ok) continue;
    try {
      renameSync(candidate, root);
      console.warn(`[user-data] 已从崩溃保护目录恢复：${candidate} -> ${root}`);
      return;
    } catch {
      // 继续尝试更旧的候选目录
    }
  }
}

function pruneUserDataBackups(root: string, keep = 1): void {
  const parent = path.dirname(root);
  try {
    const backups = readdirSync(parent)
      .filter((name) => name.startsWith(BACKUP_PREFIX))
      .map((name) => path.join(parent, name))
      .sort((a, b) => {
        try {
          return statSync(b).mtimeMs - statSync(a).mtimeMs;
        } catch {
          return 0;
        }
      });
    for (const old of backups.slice(keep)) {
      try {
        rmSync(old, { recursive: true, force: true });
      } catch {
        // 备份清理失败不影响本次导出
      }
    }
  } catch {
    // ignore
  }
}

function readDataRevision(ctx: DbContext): number {
  const row = queryOne<{ value: string }>(
    ctx.raw,
    "SELECT value FROM data_meta WHERE key = 'userdata.rev'"
  );
  const parsed = row === undefined ? 0 : Number.parseInt(row.value, 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

function writeDataRevision(ctx: DbContext, revision: number): void {
  ctx.raw
    .prepare(
      `INSERT INTO data_meta (key, value) VALUES ('userdata.rev', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    )
    .run(String(revision));
}

function safeName(value: string): string {
  return value.replace(/[\\/:*?"<>|\r\n]/g, '-').trim().slice(0, 120);
}

function parseJson<T>(value: string | null, fallback: T): T {
  if (value === null) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function sha256File(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** 原子写入：临时文件 + fsync + rename；按 UTF-8 字节分片，避免切断代理对。 */
function writeJsonPartsAtomic(file: string, parts: Iterable<string | Buffer>): number {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let total = 0;
  try {
    const fd = openSync(tmp, 'wx');
    try {
      const chunk = 64 * 1024;
      for (const part of parts) {
        const bytes = Buffer.isBuffer(part) ? part : Buffer.from(part, 'utf8');
        total += bytes.length;
        for (let offset = 0; offset < bytes.length; offset += chunk) {
          writeSync(fd, bytes.subarray(offset, offset + chunk));
        }
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // Windows 上偶发文件被 Defender 扫描占用：一次短暂重试后再失败。
    try {
      renameSync(tmp, file);
    } catch {
      const retry = `${tmp}.retry`;
      writeJsonAtomicSyncFallback(tmp, retry, file);
    }
    return total;
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw error;
  }
}

/** 原子写入：临时文件 + fsync + rename；按 UTF-8 字节分片，避免切断代理对。 */
function writeJsonAtomic(file: string, data: unknown): number {
  return writeJsonPartsAtomic(file, [`${JSON.stringify(data, null, 1)}\n`]);
}

/** rename 被占用时的兜底：先复制到目标（保留旧文件到最后一刻）再删除临时文件。 */
function writeJsonAtomicSyncFallback(tmp: string, retry: string, file: string): void {
  try {
    writeFileSyncCompat(tmp, retry);
    writeFileSyncCompat(retry, file);
  } finally {
    for (const p of [tmp, retry]) {
      try {
        unlinkSync(p);
      } catch {
        // ignore
      }
    }
  }
}

function writeFileSyncCompat(from: string, to: string): void {
  copyFileSync(from, to);
}

function questionKey(row: { id: string; externalId: string | null; fingerprint: string }): string {
  if (row.externalId !== null && row.externalId !== '') return `ext:${row.externalId}`;
  return `fp:${row.fingerprint}`;
}

function parseStoredJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string') return (value as T | null) ?? fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function questionSnapshot(row: QuestionKeyRow): QuestionSnapshot {
  return {
    id: row.id,
    questionKey: questionKey(row),
    externalId: row.externalId,
    fingerprint: row.fingerprint,
    type: row.type,
    stem: row.stem,
    options: parseStoredJson<QuestionOptions | null>(row.options, null),
    correctAnswer: parseStoredJson<string | string[]>(row.correctAnswer, ''),
    explanation: row.explanation,
    module: row.module,
    subModule: row.subModule,
    difficulty: row.difficulty,
    source: row.source,
    year: row.year,
    region: row.region,
    hasImages: row.hasImages,
    imageCount: row.imageCount,
    cognitiveLevel: row.cognitiveLevel,
    material: row.material,
    groupId: row.groupId,
    importBatchId: row.importBatchId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

function queryQuestionRows(ctx: DbContext, ids: readonly string[]): QuestionKeyRow[] {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => '?').join(',');
  return ctx.raw
    .prepare(
      `SELECT id, external_id AS externalId, fingerprint, type, stem, options,
              correct_answer AS correctAnswer, explanation, module, sub_module AS subModule,
              difficulty, source, year, region, has_images AS hasImages,
              image_count AS imageCount, cognitive_level AS cognitiveLevel, material,
              group_id AS groupId, import_batch_id AS importBatchId,
              created_at AS createdAt, updated_at AS updatedAt
       FROM questions WHERE id IN (${placeholders})`
    )
    .all(...ids) as QuestionKeyRow[];
}

interface SessionExportRow {
  id: string;
  mode: string;
  title: string;
  paperConfig: string | null;
  questionIds: string;
  startedAt: number;
  finishedAt: number | null;
  totalQuestions: number;
  answeredCount: number;
  correctCount: number;
  totalTimeSeconds: number;
  durationSeconds: number | null;
  studyMode: number;
  gradingMode: 'immediate' | 'deferred';
  lastActiveAt: number | null;
  pausedTotalMs: number;
  pausedAt: number | null;
}

/** 把数组按「约 1.5MB 一片」写成单个 JSON 或 `<base>-0001.json` 分片，返回写入文件。 */
function writeShardedArray(
  baseFile: string,
  format: string,
  items: readonly unknown[]
): { files: string[]; bytes: number } {
  const dir = path.dirname(baseFile);
  ensureDir(dir);
  const stem = path.basename(baseFile);
  const chunks: unknown[][] = [];
  let current: unknown[] = [];
  let currentBytes = 0;
  let totalBytes = 0;
  for (const item of items) {
    const size = Buffer.byteLength(JSON.stringify(item), 'utf8');
    if (current.length > 0 && currentBytes + size > SESSION_CHUNK_BYTES) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(item);
    currentBytes += size;
    totalBytes += size;
  }
  if (current.length > 0) chunks.push(current);

  // 先清理旧格式，避免 questions-0003 之类的旧分片残留。
  for (const name of readdirSync(dir)) {
    if (name === `${stem}.json` || (name.startsWith(`${stem}-`) && name.endsWith('.json'))) {
      try {
        unlinkSync(path.join(dir, name));
      } catch {
        // 删除失败不阻断导出；新文件仍会写入
      }
    }
  }

  const files: string[] = [];
  let bytes = 0;
  const writeOne = (file: string, chunk: readonly unknown[]): void => {
    bytes += writeJsonAtomic(file, {
      format,
      version: DOMAIN_VERSION,
      updatedAt: Date.now(),
      items: chunk
    });
    files.push(file);
  };

  if (chunks.length <= 1 && totalBytes <= SESSION_CHUNK_BYTES) {
    writeOne(`${baseFile}.json`, items);
  } else {
    chunks.forEach((chunk, index) => {
      writeOne(`${baseFile}-${String(index + 1).padStart(4, '0')}.json`, chunk);
    });
  }
  return { files, bytes };
}

/** 写入一场会话的目录格式：session.json + questions-*.json + answers-*.json。 */
function writeSessionDirectory(root: string, data: SessionJson): { files: string[]; bytes: number } {
  const dir = path.join(root, 'sessions', safeName(data.session.id));
  ensureDir(dir);
  // 兼容从旧单文件格式升级：同一场次不能同时留旧文件。
  const legacy = path.join(root, 'sessions', `${safeName(data.session.id)}.json`);
  if (existsSync(legacy)) {
    try {
      unlinkSync(legacy);
    } catch {
      // ignore
    }
  }
  const files: string[] = [];
  let bytes = 0;
  const metaFile = path.join(dir, 'session.json');
  bytes += writeJsonAtomic(metaFile, {
    format: SESSION_META_FORMAT,
    version: DOMAIN_VERSION,
    session: data.session,
    paper: data.paper
  });
  files.push(metaFile);
  const questions = writeShardedArray(path.join(dir, 'questions'), SESSION_QUESTIONS_FORMAT, data.questions);
  files.push(...questions.files);
  bytes += questions.bytes;
  const answers = writeShardedArray(path.join(dir, 'answers'), SESSION_ANSWERS_FORMAT, data.answers);
  files.push(...answers.files);
  bytes += answers.bytes;
  return { files, bytes };
}

/** 从 SQLite 组装一场会话的完整 JSON（题目快照 + 作答）。 */
function sessionJsonOf(ctx: DbContext, session: SessionExportRow): SessionJson {
  const questionIds = parseJson<string[]>(session.questionIds, []);
  const answers = ctx.raw
    .prepare(
      `SELECT id AS recordId, question_id AS questionId, user_answer AS userAnswer,
              is_correct AS isCorrect, time_spent_seconds AS timeSpentSeconds,
              error_reason_tag AS errorReasonTag, marked_uncertain AS markedUncertain,
              marked_favorite AS markedFavorite, redo_count AS redoCount,
              last_redo_at AS lastRedoAt, answered_at AS answeredAt, graded_at AS gradedAt
       FROM answer_records WHERE session_id = ? ORDER BY answered_at ASC`
    )
    .all(session.id) as Array<{
    recordId: string;
    questionId: string;
    userAnswer: string | null;
    isCorrect: number | null;
    timeSpentSeconds: number;
    errorReasonTag: string | null;
    markedUncertain: number;
    markedFavorite: number;
    redoCount: number;
    lastRedoAt: number | null;
    answeredAt: number;
    gradedAt: number | null;
  }>;
  const questionRows = queryQuestionRows(ctx, [
    ...new Set([...questionIds, ...answers.map((a) => a.questionId)])
  ]);
  const questions = questionRows.map(questionSnapshot);
  const keyById = new Map(questionRows.map((row) => [row.id, questionKey(row)]));
  const paperConfig = parseJson<Record<string, unknown> | null>(session.paperConfig, null);
  let paper: Record<string, unknown> | null = null;
  const source = paperConfig?.['config'] as Record<string, unknown> | undefined;
  const paperSource = typeof source?.['source'] === 'string' ? source['source'] : '';
  const paperId = typeof source?.['paperId'] === 'string' ? source['paperId'] : '';
  if (paperId !== '' || paperSource !== '') {
    const row = ctx.raw
      .prepare(
        `SELECT id, source, year, region, exam_type AS examType, variant, difficulty,
                question_count AS questionCount, image_question_count AS imageQuestionCount,
                chapters, pdf_file AS pdfFile, source_url AS sourceUrl,
                created_at AS createdAt, updated_at AS updatedAt
         FROM papers WHERE id = ? OR source = ? LIMIT 1`
      )
      .get(paperId, paperSource) as Record<string, unknown> | undefined;
    if (row !== undefined) paper = row;
  }
  return {
    format: 'gongkao-user-session',
    version: DOMAIN_VERSION,
    session: {
      id: session.id,
      mode: session.mode,
      title: session.title,
      paperConfig,
      questionIds,
      startedAt: session.startedAt,
      finishedAt: session.finishedAt,
      totalQuestions: session.totalQuestions,
      answeredCount: session.answeredCount,
      correctCount: session.correctCount,
      totalTimeSeconds: session.totalTimeSeconds,
      durationSeconds: session.durationSeconds,
      studyMode: false,
      gradingMode: session.gradingMode,
      lastActiveAt: session.lastActiveAt,
      pausedTotalMs: session.pausedTotalMs,
      pausedAt: session.pausedAt
    },
    paper,
    questions,
    answers: answers.map((answer) => ({
      recordId: answer.recordId,
      questionKey: keyById.get(answer.questionId) ?? `id:${answer.questionId}`,
      questionId: answer.questionId,
      userAnswer: parseJson<string | string[] | null>(answer.userAnswer, null),
      isCorrect: answer.isCorrect === null ? null : answer.isCorrect === 1,
      timeSpentSeconds: answer.timeSpentSeconds,
      errorReasonTag: answer.errorReasonTag,
      markedUncertain: answer.markedUncertain === 1,
      markedFavorite: answer.markedFavorite === 1,
      redoCount: answer.redoCount,
      lastRedoAt: answer.lastRedoAt,
      answeredAt: answer.answeredAt,
      gradedAt: answer.gradedAt
    }))
  };
}

function exportSessions(ctx: DbContext, root: string): { files: number; bytes: number; count: number } {
  const dir = path.join(root, 'sessions');
  ensureDir(dir);
  const sessions = ctx.raw
    .prepare(
      `SELECT id, mode, title, paper_config AS paperConfig, question_ids AS questionIds,
              started_at AS startedAt, finished_at AS finishedAt, total_questions AS totalQuestions,
              answered_count AS answeredCount, correct_count AS correctCount,
              total_time_seconds AS totalTimeSeconds, duration_seconds AS durationSeconds,
              study_mode AS studyMode, grading_mode AS gradingMode,
              last_active_at AS lastActiveAt, paused_total_ms AS pausedTotalMs, paused_at AS pausedAt
       FROM practice_sessions ORDER BY started_at ASC`
    )
    .all() as SessionExportRow[];
  const index: Array<Record<string, unknown>> = [];
  let bytes = 0;
  let files = 0;
  const knownDirs = new Set<string>();
  for (const session of sessions) {
    const data = sessionJsonOf(ctx, session);
    const written = writeSessionDirectory(root, data);
    bytes += written.bytes;
    files += written.files.length;
    knownDirs.add(safeName(session.id));
    index.push({
      sessionId: session.id,
      file: `${safeName(session.id)}/session.json`,
      mode: session.mode,
      title: session.title,
      startedAt: session.startedAt,
      finishedAt: session.finishedAt,
      gradingMode: session.gradingMode,
      questionCount: data.session.questionIds.length,
      answerCount: data.answers.length,
      updatedAt: Date.now()
    });
  }
  // 清理数据库中已不存在的旧场次（单文件或目录）。
  for (const name of readdirSync(dir)) {
    if (name === 'index.json') continue;
    const full = path.join(dir, name);
    if (name.endsWith('.json')) {
      try {
        unlinkSync(full);
      } catch {
        // ignore
      }
      continue;
    }
    if (!knownDirs.has(name)) {
      try {
        rmSync(full, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
  const indexBytes = writeJsonAtomic(path.join(dir, 'index.json'), {
    format: 'gongkao-user-sessions-index',
    version: DOMAIN_VERSION,
    updatedAt: Date.now(),
    sessions: index
  });
  return { files: files + 1, bytes: bytes + indexBytes, count: sessions.length };
}

function exportNotes(
  ctx: DbContext,
  root: string
): { count: number; bytes: number; files: number } {
  const dir = path.join(root, 'notes');
  ensureDir(dir);
  const noteRows = ctx.raw
    .prepare(
      `SELECT n.id, n.target_type AS targetType, n.target_id AS targetId, n.title,
              n.content_markdown AS content, n.content_json AS contentJson,
              n.created_at AS createdAt, n.updated_at AS updatedAt,
              q.id AS questionId
       FROM notes n LEFT JOIN questions q ON n.target_type = 'question' AND q.id = n.target_id
       ORDER BY n.updated_at ASC`
    )
    .all() as Array<Record<string, unknown>>;
  const questionIds = noteRows.map((row) => row['questionId']).filter((id): id is string => typeof id === 'string');
  const questions = queryQuestionRows(ctx, [...new Set(questionIds)]);
  const qById = new Map(questions.map((q) => [q.id, q]));
  const questionNotes = noteRows.filter((row) => row['targetType'] === 'question');
  const otherNotes = noteRows.filter((row) => row['targetType'] !== 'question');
  let bytes = 0;
  let files = 0;
  const writeNotes = (name: string, rows: Array<Record<string, unknown>>): void => {
    const data = {
      format: 'gongkao-user-notes',
      version: DOMAIN_VERSION,
      updatedAt: Date.now(),
      notes: rows.map((row) => {
        const q = typeof row['questionId'] === 'string' ? qById.get(row['questionId']) : undefined;
        return {
          id: row['id'],
          targetType: row['targetType'],
          targetId: row['targetId'],
          questionKey: q === undefined ? null : questionKey(q),
          question: q === undefined ? null : questionSnapshot(q),
          title: row['title'],
          content: row['content'],
          contentJson: row['contentJson'],
          createdAt: row['createdAt'],
          updatedAt: row['updatedAt']
        };
      })
    };
    const size = writeJsonAtomic(path.join(dir, name), data);
    bytes += size;
    files += 1;
  };
  writeNotes('question.json', questionNotes);
  writeNotes('other.json', otherNotes);
  return { count: noteRows.length, bytes, files };
}

function exportFlags(
  ctx: DbContext,
  root: string
): { count: number; bytes: number; files: number } {
  const flagRows = ctx.raw
    .prepare(
      `SELECT f.question_id AS questionId, f.marked_favorite AS markedFavorite,
              f.marked_uncertain AS markedUncertain, f.favorite_at AS favoriteAt,
              f.uncertain_at AS uncertainAt, f.updated_at AS updatedAt
       FROM question_latest_flags f JOIN questions q ON q.id = f.question_id
       ORDER BY f.updated_at ASC`
    )
    .all() as Array<Record<string, unknown>>;
  const flagQuestions = queryQuestionRows(ctx, [...new Set(flagRows.map((row) => String(row['questionId'])))]);
  const flagQById = new Map(flagQuestions.map((q) => [q.id, q]));
  const flags = flagRows.map((row) => {
    const q = flagQById.get(String(row['questionId']));
    return {
      questionKey: q === undefined ? `id:${String(row['questionId'])}` : questionKey(q),
      question: q === undefined ? null : questionSnapshot(q),
      favorite: row['markedFavorite'] === 1,
      favoriteAt: row['favoriteAt'],
      uncertain: row['markedUncertain'] === 1,
      uncertainAt: row['uncertainAt'],
      updatedAt: row['updatedAt']
    };
  });
  return writeCollectionSharded(root, 'flags', 'gongkao-user-flags', 'flags', flags);
}

function exportSettings(
  ctx: DbContext,
  root: string
): { count: number; bytes: number; files: number } {
  const rows = ctx.raw
    .prepare('SELECT key, value, updated_at AS updatedAt FROM app_kv ORDER BY key')
    .all() as Array<{ key: string; value: string; updatedAt: number }>;
  const excluded = /(token|secret|api[._-]?key|password|source\.index|source\.provenance|content\.pack)/i;
  const kv: Record<string, string> = {};
  for (const row of rows) {
    if (!excluded.test(row.key)) kv[row.key] = row.value;
  }
  const size = writeJsonAtomic(path.join(root, 'settings.json'), {
    format: 'gongkao-user-settings',
    version: DOMAIN_VERSION,
    updatedAt: Date.now(),
    kv
  });
  return { count: Object.keys(kv).length, bytes: size, files: 1 };
}

/**
 * 顶层集合写入：不超过阈值时保持旧单文件格式；超过 2MB 或 2000 条时写入
 * `<name>/part-0001.json` 分片，读取端两种格式都兼容。
 */
function writeCollectionSharded(
  root: string,
  name: string,
  format: string,
  field: string,
  items: readonly unknown[]
): { count: number; bytes: number; files: number } {
  const single = path.join(root, `${name}.json`);
  const dir = path.join(root, name);
  const chunks: unknown[][] = [];
  let current: unknown[] = [];
  let currentBytes = 0;
  let totalBytes = 0;
  for (const item of items) {
    const size = Buffer.byteLength(JSON.stringify(item), 'utf8');
    if (
      current.length > 0 &&
      (currentBytes + size > COLLECTION_SHARD_BYTES || current.length >= COLLECTION_SHARD_ITEMS)
    ) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(item);
    currentBytes += size;
    totalBytes += size;
  }
  if (current.length > 0) chunks.push(current);

  // 先删除旧格式，避免单文件与分片目录同时存在导致重复导入。
  for (const target of [single, dir]) {
    try {
      rmSync(target, { recursive: true, force: true });
    } catch {
      // 删除失败不阻断写入
    }
  }

  let bytes = 0;
  let files = 0;
  if (chunks.length <= 1 && totalBytes <= COLLECTION_SHARD_BYTES) {
    ensureDir(root);
    bytes += writeJsonAtomic(single, {
      format,
      version: DOMAIN_VERSION,
      updatedAt: Date.now(),
      [field]: items
    });
    files = 1;
  } else {
    ensureDir(dir);
    chunks.forEach((chunk, index) => {
      bytes += writeJsonAtomic(path.join(dir, `part-${String(index + 1).padStart(4, '0')}.json`), {
        format,
        version: DOMAIN_VERSION,
        updatedAt: Date.now(),
        items: chunk
      });
      files += 1;
    });
  }
  return { count: items.length, bytes, files };
}

function readCollectionItems(root: string, name: string, field = 'items'): unknown[] {
  const out: unknown[] = [];
  const single = path.join(root, `${name}.json`);
  if (existsSync(single)) {
    try {
      const data = JSON.parse(readFileSync(single, 'utf8')) as Record<string, unknown>;
      if (Array.isArray(data[field])) out.push(...data[field]);
      else if (Array.isArray(data['items'])) out.push(...data['items']);
    } catch {
      // 坏文件按空集合处理
    }
  }
  const dir = path.join(root, name);
  if (existsSync(dir)) {
    try {
      const parts = readdirSync(dir)
        .filter((file) => /^part-\d+\.json$/.test(file))
        .sort();
      for (const file of parts) {
        try {
          const data = JSON.parse(readFileSync(path.join(dir, file), 'utf8')) as Record<string, unknown>;
          if (Array.isArray(data[field])) out.push(...data[field]);
          else if (Array.isArray(data['items'])) out.push(...data['items']);
        } catch {
          // 单个分片损坏不阻断其他分片
        }
      }
    } catch {
      // ignore
    }
  }
  return out;
}

function exportTable(
  ctx: DbContext,
  root: string,
  name: string,
  sql: string,
  map?: (row: Record<string, unknown>) => Record<string, unknown>
): { count: number; bytes: number; files: number } {
  const rows = ctx.raw.prepare(sql).all() as Array<Record<string, unknown>>;
  const items = map === undefined ? rows : rows.map(map);
  return writeCollectionSharded(root, name, `gongkao-user-${name}`, 'items', items);
}

function exportQuestions(
  ctx: DbContext,
  root: string
): { count: number; bytes: number; files: number } {
  const rows = ctx.raw
    .prepare(
      `SELECT id, external_id AS externalId, fingerprint, type, stem, options,
              correct_answer AS correctAnswer, explanation, module, sub_module AS subModule,
              difficulty, source, year, region, has_images AS hasImages,
              image_count AS imageCount, cognitive_level AS cognitiveLevel, material,
              group_id AS groupId, import_batch_id AS importBatchId,
              created_at AS createdAt, updated_at AS updatedAt
       FROM questions
       WHERE import_batch_id IS NULL
          OR import_batch_id NOT IN (
            SELECT id FROM import_batches
            WHERE source_file LIKE 'content-pack:%'
               OR source_file LIKE 'source-library:%'
               OR source_file LIKE 'source-compose:%'
          )
       ORDER BY created_at ASC`
    )
    .all() as QuestionKeyRow[];
  const data = {
    format: 'gongkao-user-manual-questions',
    version: DOMAIN_VERSION,
    updatedAt: Date.now(),
    questions: rows.map(questionSnapshot)
  };
  const size = writeJsonAtomic(path.join(root, 'questions', 'manual.json'), data);
  return { count: rows.length, bytes: size, files: 1 };
}

function exportQuestionEdits(
  ctx: DbContext,
  root: string
): { count: number; bytes: number; files: number } {
  const rows = ctx.raw
    .prepare(
      `SELECT id, external_id AS externalId, fingerprint, type, stem, options,
              correct_answer AS correctAnswer, explanation, module, sub_module AS subModule,
              difficulty, source, year, region, has_images AS hasImages,
              image_count AS imageCount, cognitive_level AS cognitiveLevel, material,
              group_id AS groupId, import_batch_id AS importBatchId,
              created_at AS createdAt, updated_at AS updatedAt
       FROM questions
       WHERE import_batch_id IS NOT NULL AND updated_at > created_at
       ORDER BY updated_at ASC`
    )
    .all() as QuestionKeyRow[];
  const data = {
    format: 'gongkao-user-question-edits',
    version: DOMAIN_VERSION,
    updatedAt: Date.now(),
    questions: rows.map(questionSnapshot)
  };
  const size = writeJsonAtomic(path.join(root, 'questions', 'edits.json'), data);
  return { count: rows.length, bytes: size, files: 1 };
}

function exportTags(
  ctx: DbContext,
  root: string
): { count: number; bytes: number; files: number } {
  const tags = ctx.raw.prepare('SELECT id, name, category FROM tags ORDER BY name').all() as Array<{
    id: string;
    name: string;
    category: string;
  }>;
  const links = ctx.raw
    .prepare(
      `SELECT q.id AS id, q.external_id AS externalId, q.fingerprint, t.name AS tag
       FROM question_tags qt JOIN questions q ON q.id = qt.question_id JOIN tags t ON t.id = qt.tag_id`
    )
    .all() as Array<{ id: string; externalId: string | null; fingerprint: string; tag: string }>;
  const questions = queryQuestionRows(ctx, [...new Set(links.map((row) => row.id))]);
  const data = {
    format: 'gongkao-user-tags',
    version: DOMAIN_VERSION,
    updatedAt: Date.now(),
    tags,
    questions: questions.map(questionSnapshot),
    links: links.map((row) => ({
      questionKey: questionKey(row),
      tag: row.tag
    }))
  };
  const size = writeJsonAtomic(path.join(root, 'tags.json'), data);
  return { count: tags.length + links.length, bytes: size, files: 1 };
}

function exportDrills(
  ctx: DbContext,
  root: string
): { count: number; bytes: number; files: number } {
  const rows = ctx.raw
    .prepare(
      `SELECT id, title, target_module AS targetModule, target_tags AS targetTags,
              question_ids AS questionIds, generated_by AS generatedBy, status,
              created_at AS createdAt
       FROM special_drills ORDER BY created_at ASC`
    )
    .all() as Array<Record<string, unknown>>;
  const allIds = new Set<string>();
  const items = rows.map((row) => {
    const questionIds = parseStoredJson<string[]>(row['questionIds'], []);
    for (const id of questionIds) allIds.add(id);
    return {
      ...row,
      targetTags: parseStoredJson(row['targetTags'], []),
      questionIds
    };
  });
  const questions = queryQuestionRows(ctx, [...allIds]);
  const data = {
    format: 'gongkao-user-drills',
    version: DOMAIN_VERSION,
    updatedAt: Date.now(),
    items,
    questions: questions.map(questionSnapshot)
  };
  const size = writeJsonAtomic(path.join(root, 'drills.json'), data);
  return { count: rows.length, bytes: size, files: 1 };
}

function exportEssayDrafts(
  ctx: DbContext,
  root: string
): { count: number; bytes: number; files: number } {
  const rows = ctx.raw
    .prepare(
      `SELECT id, question_id AS questionId, draft_content AS draftContent,
              ai_feedback AS aiFeedback, self_assessment_score AS selfAssessmentScore,
              created_at AS createdAt
       FROM essay_drafts ORDER BY created_at ASC`
    )
    .all() as Array<Record<string, unknown>>;
  const questionIds = rows
    .map((row) => row['questionId'])
    .filter((id): id is string => typeof id === 'string');
  const questions = queryQuestionRows(ctx, [...new Set(questionIds)]);
  const data = {
    format: 'gongkao-user-essay-drafts',
    version: DOMAIN_VERSION,
    updatedAt: Date.now(),
    items: rows,
    questions: questions.map(questionSnapshot)
  };
  const size = writeJsonAtomic(path.join(root, 'essay-drafts.json'), data);
  return { count: rows.length, bytes: size, files: 1 };
}

/** 导出全部个人数据；返回 manifest 路径与统计。 */
export function exportAllUserData(
  ctx: DbContext,
  options: UserDataExportOptions = {}
): UserDataExportReport {
  const root = rootDir();
  recoverUserDataRoot(root);
  const dbCounts = {
    sessions: (ctx.raw.prepare('SELECT COUNT(*) AS c FROM practice_sessions').get() as { c: number }).c,
    answers: (ctx.raw.prepare('SELECT COUNT(*) AS c FROM answer_records').get() as { c: number }).c,
    notes: (ctx.raw.prepare('SELECT COUNT(*) AS c FROM notes').get() as { c: number }).c,
    flags: (ctx.raw.prepare('SELECT COUNT(*) AS c FROM question_latest_flags').get() as { c: number }).c
  };
  const existingManifest = readManifest(root);
  const existingCounts =
    existingManifest !== null && typeof existingManifest.counts === 'object'
      ? existingManifest.counts
      : {};
  const existingSessions = countSessionJsonFiles(root);
  const hasExistingData =
    existingSessions > 0 ||
    hasAnyExistingUserData(root) ||
    Object.values(existingCounts).some((value) => Number(value) > 0);
  const dbRev = readDataRevision(ctx);
  const manifestHasMore =
    existingManifest !== null &&
    ((existingCounts['sessions'] ?? 0) > dbCounts.sessions ||
      (existingCounts['answers'] ?? 0) > dbCounts.answers ||
      (existingCounts['notes'] ?? 0) > dbCounts.notes);
  const manifestIsNewer =
    existingManifest !== null &&
    (dbRev === 0 || existingManifest.updatedAt > dbRev) &&
    manifestHasMore;

  // P0 防线：数据库为空但 user-data 已有任何个人数据时，绝不允许用空库覆盖真源。
  // 例外：dbRev 与当前 manifest 完全一致，说明是用户在本应用内主动删空后的正常导出，
  // 不是数据库丢失/导入失败；仍保留时间戳备份，可回滚。
  const revisionMatchesManifest =
    existingManifest !== null && dbRev > 0 && dbRev === existingManifest.updatedAt;
  if (
    !options.allowEmpty &&
    dbCounts.sessions === 0 &&
    hasExistingData &&
    !revisionMatchesManifest
  ) {
    throw new Error('数据库为空但 user-data 已有个人数据，已拒绝导出以避免覆盖真源');
  }
  if (!options.allowEmpty && manifestIsNewer) {
    throw new Error(
      'user-data 比当前数据库更新，已拒绝导出以避免旧数据库覆盖较新的 JSON；请先恢复/导入个人数据'
    );
  }

  const parent = path.dirname(root);
  ensureDir(parent);
  const stage = path.join(parent, `${STAGING_PREFIX}${process.pid}-${Date.now()}`);
  rmSync(stage, { recursive: true, force: true });
  ensureDir(stage);

  try {
    const sessions = exportSessions(ctx, stage);
    const notes = exportNotes(ctx, stage);
    const flags = exportFlags(ctx, stage);
    const manualQuestions = exportQuestions(ctx, stage);
    const questionEdits = exportQuestionEdits(ctx, stage);
    const tags = exportTags(ctx, stage);
    const settings = exportSettings(ctx, stage);
    const goals = exportTable(
      ctx,
      stage,
      'goals',
      `SELECT id, target_score AS targetScore, module_targets AS moduleTargets,
              exam_date AS examDate, created_at AS createdAt, updated_at AS updatedAt
       FROM study_goals`,
      (row) => ({ ...row, moduleTargets: parseStoredJson(row['moduleTargets'], {}) })
    );
    const drills = exportDrills(ctx, stage);
    const essays = exportEssayDrafts(ctx, stage);
    const stats = exportTable(
      ctx,
      stage,
      'stats-snapshots',
      `SELECT id, kind, score_estimate AS scoreEstimate, total_answers AS totalAnswers,
              total_correct AS totalCorrect, session_id AS sessionId, session_score AS sessionScore,
              module_vector AS moduleVector, captured_at AS capturedAt
       FROM stats_snapshots`,
      (row) => ({ ...row, moduleVector: parseStoredJson(row['moduleVector'], {}) })
    );
    const analyses = exportTable(
      ctx,
      stage,
      'ai-analyses',
      `SELECT id, scope, input_snapshot AS inputSnapshot, output_markdown AS outputMarkdown,
              model_used AS modelUsed, created_at AS createdAt
       FROM ai_analyses`,
      (row) => ({ ...row, inputSnapshot: parseStoredJson(row['inputSnapshot'], {}) })
    );
    const batches = exportTable(
      ctx,
      stage,
      'import-batches',
      `SELECT id, source_file AS sourceFile, format, strategy, total_rows AS totalRows,
              imported, skipped, overwritten, kept, failed_count AS failedCount,
              started_at AS startedAt, finished_at AS finishedAt
       FROM import_batches`
    );
    const wrongOverrides = exportTable(
      ctx,
      stage,
      'wrong-book-overrides',
      `SELECT question_id AS questionId, state, updated_at AS updatedAt
       FROM wrong_book_overrides ORDER BY updated_at ASC`
    );

    const counts: Record<string, number> = {
      sessions: sessions.count,
      answers: dbCounts.answers,
      notes: notes.count,
      flags: flags.count,
      manualQuestions: manualQuestions.count,
      questionEdits: questionEdits.count,
      tags: tags.count,
      settings: settings.count,
      goals: goals.count,
      drills: drills.count,
      essays: essays.count,
      stats: stats.count,
      analyses: analyses.count,
      batches: batches.count,
      wrongOverrides: wrongOverrides.count
    };

    const files: Record<string, ManifestFile> = {};
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        const st = statSync(full);
        if (st.isDirectory()) {
          walk(full);
        } else if (name.endsWith('.json')) {
          const rel = path.relative(stage, full).replace(/\\/g, '/');
          if (rel === MANIFEST_FILE) continue;
          files[rel] = {
            sha256: sha256File(full),
            bytes: st.size,
            count: 1
          };
        }
      }
    };
    walk(stage);
    const manifest: UserDataManifest = {
      format: FORMAT,
      formatVersion: FORMAT_VERSION,
      createdAt: existingManifest?.createdAt ?? Date.now(),
      updatedAt: Date.now(),
      complete: true,
      counts,
      files
    };
    const stageManifestPath = path.join(stage, MANIFEST_FILE);
    writeJsonAtomic(stageManifestPath, manifest);

    const stageVerification = verifyUserDataExport(stage);
    if (!stageVerification.ok) {
      throw new Error(`导出校验失败：${stageVerification.errors.slice(0, 5).join('；')}`);
    }

    let backupPath: string | null = null;
    if (existsSync(root)) {
      backupPath = path.join(parent, `${BACKUP_PREFIX}${Date.now()}`);
      rmSync(backupPath, { recursive: true, force: true });
      renameSync(root, backupPath);
    }
    try {
      renameSync(stage, root);
    } catch (error) {
      if (backupPath !== null && existsSync(backupPath) && !existsSync(root)) {
        renameSync(backupPath, root);
      }
      throw error;
    }
    if (backupPath !== null) pruneUserDataBackups(root, 1);
    writeDataRevision(ctx, manifest.updatedAt);
    clearDirtyScopes();
    userDataDirty = false;

    const totalBytes = Object.values(files).reduce((sum, f) => sum + f.bytes, 0);
    return {
      root,
      manifestPath: path.join(root, MANIFEST_FILE),
      counts,
      files:
        sessions.files +
        notes.files +
        flags.files +
        manualQuestions.files +
        questionEdits.files +
        tags.files +
        settings.files +
        goals.files +
        drills.files +
        essays.files +
        stats.files +
        analyses.files +
        batches.files +
        wrongOverrides.files,
      bytes: totalBytes,
      backupPath
    };
  } catch (error) {
    try {
      rmSync(stage, { recursive: true, force: true });
    } catch {
      // ignore
    }
    throw error;
  }
}

/** 校验 manifest 与所有文件的 sha256/大小/JSON 可解析性。 */
export function verifyUserDataExport(
  root: string = rootDir()
): { ok: boolean; errors: string[]; manifestPath: string } {
  const errors: string[] = [];
  const manifestPath = path.join(root, MANIFEST_FILE);
  if (!existsSync(manifestPath)) return { ok: false, errors: ['manifest.json 不存在'], manifestPath };
  let manifest: UserDataManifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as UserDataManifest;
  } catch (error) {
    return { ok: false, errors: [`manifest.json 无法解析：${String(error)}`], manifestPath };
  }
  if (manifest.format !== FORMAT) errors.push('manifest.format 不匹配');
  if (manifest.formatVersion > FORMAT_VERSION) errors.push('manifest.formatVersion 过高');
  if (manifest.complete !== true) errors.push('manifest.complete 不是 true');
  if (typeof manifest.files !== 'object' || manifest.files === null) {
    errors.push('manifest.files 缺失或格式不正确');
    return { ok: false, errors, manifestPath };
  }
  for (const [rel, meta] of Object.entries(manifest.files)) {
    let file: string;
    try {
      file = resolveInside(root, rel, 'manifest.files');
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      continue;
    }
    if (!existsSync(file)) {
      errors.push(`${rel} 缺失`);
      continue;
    }
    const st = statSync(file);
    if (st.size !== meta.bytes) errors.push(`${rel} 大小不一致`);
    if (sha256File(file) !== meta.sha256) errors.push(`${rel} sha256 不一致`);
    try {
      JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      errors.push(`${rel} 不是合法 JSON`);
    }
  }
  return { ok: errors.length === 0, errors, manifestPath };
}

/** 关闭前把 manifest 计数与 DB 实际行数对账（文件校验之外的数据库一致性检查）。 */
export function verifyUserDataCounts(
  ctx: DbContext,
  root: string = rootDir()
): { ok: boolean; errors: string[] } {
  const manifest = readManifest(root);
  if (manifest === null) return { ok: false, errors: ['manifest.json 不存在'] };
  const manifestCounts =
    typeof manifest.counts === 'object' && manifest.counts !== null ? manifest.counts : {};
  const count = (sql: string): number =>
    (ctx.raw.prepare(sql).get() as { c: number }).c;
  const actual: Record<string, number> = {
    sessions: count('SELECT COUNT(*) AS c FROM practice_sessions'),
    answers: count('SELECT COUNT(*) AS c FROM answer_records'),
    notes: count('SELECT COUNT(*) AS c FROM notes'),
    flags: count('SELECT COUNT(*) AS c FROM question_latest_flags'),
    manualQuestions: count(
      `SELECT COUNT(*) AS c FROM questions
       WHERE import_batch_id IS NULL
          OR import_batch_id NOT IN (
            SELECT id FROM import_batches
            WHERE source_file LIKE 'content-pack:%'
               OR source_file LIKE 'source-library:%'
               OR source_file LIKE 'source-compose:%'
          )`
    ),
    questionEdits: count(
      'SELECT COUNT(*) AS c FROM questions WHERE import_batch_id IS NOT NULL AND updated_at > created_at'
    ),
    tags: count(
      'SELECT (SELECT COUNT(*) FROM tags) + (SELECT COUNT(*) FROM question_tags) AS c'
    ),
    settings: (
      ctx.raw.prepare('SELECT key FROM app_kv').all() as Array<{ key: string }>
    ).filter(
      (row) =>
        !/(token|secret|api[._-]?key|password|source\.index|source\.provenance|content\.pack)/i.test(
          row.key
        )
    ).length,
    goals: count('SELECT COUNT(*) AS c FROM study_goals'),
    drills: count('SELECT COUNT(*) AS c FROM special_drills'),
    essays: count('SELECT COUNT(*) AS c FROM essay_drafts'),
    stats: count('SELECT COUNT(*) AS c FROM stats_snapshots'),
    analyses: count('SELECT COUNT(*) AS c FROM ai_analyses'),
    batches: count('SELECT COUNT(*) AS c FROM import_batches'),
    // 与 exportAllUserData / collectUserDataCounts 保持同一口径：
    // 漏掉这张表会让「关闭前校验」永远发现不了错题覆盖丢失。
    wrongOverrides: count('SELECT COUNT(*) AS c FROM wrong_book_overrides')
  };
  const errors: string[] = [];
  for (const [key, value] of Object.entries(actual)) {
    const expected = manifestCounts[key];
    // 升级兼容：旧版 manifest 没有 wrongOverrides 计数。实际为 0 时视为一致，
    // 避免升级后第一次关闭因「缺失 vs 0」被误判为保存失败；实际 > 0 仍必须报错。
    if (expected === undefined && key === 'wrongOverrides' && value === 0) continue;
    if ((expected ?? -1) !== value) {
      errors.push(`${key}: manifest=${String(expected ?? '缺失')} db=${value}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

/* ============================== 导入 / 重建 ============================== */

function readManifest(root: string = rootDir()): UserDataManifest | null {
  const file = path.join(root, MANIFEST_FILE);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as UserDataManifest;
  } catch {
    return null;
  }
}

function mappedQuestion(
  ctx: DbContext,
  snapshot: QuestionSnapshot | undefined,
  questionId: string | undefined
): { id: string; key: string } | null {
  if (snapshot === undefined) {
    if (questionId === undefined) return null;
    const row = ctx.raw
      .prepare('SELECT id, external_id AS externalId, fingerprint FROM questions WHERE id = ?')
      .get(questionId) as { id: string; externalId: string | null; fingerprint: string } | undefined;
    if (row === undefined) return null;
    return { id: row.id, key: questionKey(row) };
  }
  const existing = ctx.raw
    .prepare(
      `SELECT id, external_id AS externalId, fingerprint FROM questions
       WHERE (external_id IS NOT NULL AND external_id = ?) OR fingerprint = ? LIMIT 1`
    )
    .get(snapshot.externalId, snapshot.fingerprint) as
    | { id: string; externalId: string | null; fingerprint: string }
    | undefined;
  if (existing !== undefined) return { id: existing.id, key: questionKey(existing) };
  const id = snapshot.id !== '' ? snapshot.id : randomUUID();
  const now = Date.now();
  try {
    ctx.raw
      .prepare(
        `INSERT INTO questions
          (id, type, stem, options, correct_answer, explanation, module, sub_module, difficulty,
           source, year, external_id, region, has_images, image_count, cognitive_level, material,
           group_id, fingerprint, import_batch_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        snapshot.type,
        snapshot.stem,
        snapshot.options === null ? null : JSON.stringify(snapshot.options),
        JSON.stringify(snapshot.correctAnswer),
        snapshot.explanation,
        snapshot.module,
        snapshot.subModule,
        snapshot.difficulty,
        snapshot.source,
        snapshot.year,
        snapshot.externalId,
        snapshot.region,
        snapshot.hasImages ? 1 : 0,
        snapshot.imageCount,
        snapshot.cognitiveLevel,
        snapshot.material,
        snapshot.groupId,
        snapshot.fingerprint,
        snapshot.importBatchId,
        snapshot.createdAt || now,
        snapshot.updatedAt || now
      );
  } catch (error) {
    // 并发/重复导出时可能已被另一路径插入：按 externalId/fingerprint 再查一次。
    const again = ctx.raw
      .prepare(
        `SELECT id, external_id AS externalId, fingerprint FROM questions
         WHERE (external_id IS NOT NULL AND external_id = ?) OR fingerprint = ? LIMIT 1`
      )
      .get(snapshot.externalId, snapshot.fingerprint) as
      | { id: string; externalId: string | null; fingerprint: string }
      | undefined;
    if (again === undefined) throw error;
    return { id: again.id, key: questionKey(again) };
  }
  return { id, key: snapshot.questionKey };
}

function importQuestionsAndTags(ctx: DbContext, root: string): void {
  const manualFile = path.join(root, 'questions', 'manual.json');
  if (existsSync(manualFile)) {
    const data = JSON.parse(readFileSync(manualFile, 'utf8')) as { questions?: QuestionSnapshot[] };
    for (const question of data.questions ?? []) mappedQuestion(ctx, question, question.id);
  }
  const editsFile = path.join(root, 'questions', 'edits.json');
  if (existsSync(editsFile)) {
    const data = JSON.parse(readFileSync(editsFile, 'utf8')) as { questions?: QuestionSnapshot[] };
    for (const question of data.questions ?? []) {
      const mapped = mappedQuestion(ctx, question, question.id);
      if (mapped === null) continue;
      ctx.raw
        .prepare(
          `UPDATE questions SET type = ?, stem = ?, options = ?, correct_answer = ?,
             explanation = ?, module = ?, sub_module = ?, difficulty = ?, source = ?, year = ?,
             region = ?, has_images = ?, image_count = ?, cognitive_level = ?, material = ?,
             group_id = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          question.type,
          question.stem,
          question.options === null ? null : JSON.stringify(question.options),
          JSON.stringify(question.correctAnswer),
          question.explanation,
          question.module,
          question.subModule,
          question.difficulty,
          question.source,
          question.year,
          question.region,
          question.hasImages ? 1 : 0,
          question.imageCount,
          question.cognitiveLevel,
          question.material,
          question.groupId,
          question.updatedAt || Date.now(),
          mapped.id
        );
    }
  }
  const tagsFile = path.join(root, 'tags.json');
  if (!existsSync(tagsFile)) return;
  const data = JSON.parse(readFileSync(tagsFile, 'utf8')) as {
    tags?: Array<{ name?: string; category?: string }>;
    links?: Array<{ questionKey?: string; tag?: string }>;
    questions?: QuestionSnapshot[];
  };
  const snapshotQuestions = new Map<string, QuestionSnapshot>();
  for (const question of data.questions ?? []) {
    snapshotQuestions.set(question.questionKey, question);
    mappedQuestion(ctx, question, question.id);
  }
  const tagIds = new Map<string, string>();
  for (const tag of data.tags ?? []) {
    const name = typeof tag.name === 'string' ? tag.name : '';
    if (name === '') continue;
    const existing = ctx.raw.prepare('SELECT id FROM tags WHERE name = ?').get(name) as
      | { id: string }
      | undefined;
    const id = existing?.id ?? randomUUID();
    if (existing === undefined) {
      ctx.raw
        .prepare('INSERT INTO tags (id, name, category) VALUES (?, ?, ?)')
        .run(id, name, tag.category ?? 'custom');
    }
    tagIds.set(name, id);
  }
  for (const link of data.links ?? []) {
    if (typeof link.tag !== 'string' || typeof link.questionKey !== 'string') continue;
    const tagId = tagIds.get(link.tag);
    if (tagId === undefined) continue;
    let questionId: string | null = null;
    const snapshot = snapshotQuestions.get(link.questionKey);
    if (snapshot !== undefined) {
      questionId = mappedQuestion(ctx, snapshot, snapshot.id)?.id ?? null;
    }
    if (questionId === null && link.questionKey.startsWith('ext:')) {
      const ext = link.questionKey.slice(4);
      const row = ctx.raw.prepare('SELECT id FROM questions WHERE external_id = ?').get(ext) as
        | { id: string }
        | undefined;
      questionId = row?.id ?? null;
    } else if (questionId === null && link.questionKey.startsWith('fp:')) {
      const fp = link.questionKey.slice(3);
      const row = ctx.raw.prepare('SELECT id FROM questions WHERE fingerprint = ?').get(fp) as
        | { id: string }
        | undefined;
      questionId = row?.id ?? null;
    }
    if (questionId === null) continue;
    ctx.raw
      .prepare('INSERT OR IGNORE INTO question_tags (question_id, tag_id) VALUES (?, ?)')
      .run(questionId, tagId);
  }
}

function readJsonArrayFiles(dir: string, stem: string, field = 'items'): unknown[] {
  const out: unknown[] = [];
  const single = path.join(dir, `${stem}.json`);
  if (existsSync(single)) {
    try {
      const data = JSON.parse(readFileSync(single, 'utf8')) as Record<string, unknown> | unknown[];
      if (Array.isArray(data)) out.push(...data);
      else if (Array.isArray(data[field])) out.push(...data[field]);
      else if (Array.isArray(data['items'])) out.push(...data['items']);
    } catch {
      // 坏文件按空集合处理，交给后续校验/用户恢复
    }
  }
  try {
    const parts = readdirSync(dir)
      .filter((name) => name.startsWith(`${stem}-`) && name.endsWith('.json'))
      .sort();
    for (const name of parts) {
      try {
        const data = JSON.parse(readFileSync(path.join(dir, name), 'utf8')) as Record<string, unknown>;
        if (Array.isArray(data[field])) out.push(...data[field]);
        else if (Array.isArray(data['items'])) out.push(...data['items']);
      } catch {
        // 单个分片损坏不阻断其他分片
      }
    }
  } catch {
    // ignore
  }
  return out;
}

function importSessions(ctx: DbContext, root: string): { sessions: number; answers: number } {
  const sessionRoot = path.join(root, 'sessions');
  if (!existsSync(sessionRoot)) return { sessions: 0, answers: 0 };
  let entries: Array<{ file?: string; sessionId?: string }> = [];
  const indexFile = path.join(sessionRoot, 'index.json');
  if (existsSync(indexFile)) {
    try {
      const index = JSON.parse(readFileSync(indexFile, 'utf8')) as {
        sessions?: Array<{ file?: string; sessionId?: string }>;
      };
      entries = index.sessions ?? [];
    } catch {
      entries = [];
    }
  }
  // 兼容没有 index.json 的旧目录/旧备份：扫描单文件与新的 session 目录。
  if (entries.length === 0) {
    for (const entry of readdirSync(sessionRoot, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.json') && entry.name !== 'index.json') {
        entries.push({ file: entry.name });
      } else if (entry.isDirectory() && existsSync(path.join(sessionRoot, entry.name, 'session.json'))) {
        entries.push({ file: `${entry.name}/session.json` });
      }
    }
  }
  let importedSessions = 0;
  let importedAnswers = 0;
  for (const entry of entries) {
    if (typeof entry.file !== 'string') continue;
    let file: string;
    try {
      file = resolveInside(sessionRoot, entry.file, 'sessions/index.json');
    } catch {
      continue;
    }
    if (!existsSync(file)) continue;
    let data: SessionJson;
    if (path.basename(file) === 'session.json') {
      const meta = JSON.parse(readFileSync(file, 'utf8')) as {
        format?: string;
        version?: number;
        session?: SessionJson['session'];
        paper?: Record<string, unknown> | null;
      };
      if (meta.session === undefined) continue;
      const sessionDir = path.dirname(file);
      data = {
        format: 'gongkao-user-session',
        version: meta.version ?? DOMAIN_VERSION,
        session: meta.session,
        paper: meta.paper ?? null,
        questions: readJsonArrayFiles(sessionDir, 'questions') as QuestionSnapshot[],
        answers: readJsonArrayFiles(sessionDir, 'answers') as SessionJson['answers']
      };
    } else {
      data = JSON.parse(readFileSync(file, 'utf8')) as SessionJson;
    }
    if (data.format !== 'gongkao-user-session' || data.session === undefined) continue;
    const snapshots = new Map<string, QuestionSnapshot>();
    for (const q of data.questions ?? []) snapshots.set(q.questionKey, q);
    const keyToId = new Map<string, string>();
    const sessionQuestionIds: string[] = [];
    for (const qid of data.session.questionIds ?? []) {
      const snapshot = snapshots.get(qid) ?? [...snapshots.values()].find((q) => q.id === qid);
      const mapped = mappedQuestion(ctx, snapshot, qid);
      if (mapped !== null) {
        sessionQuestionIds.push(mapped.id);
        keyToId.set(mapped.key, mapped.id);
      }
    }
    for (const q of snapshots.values()) {
      const mapped = mappedQuestion(ctx, q, q.id);
      if (mapped !== null) keyToId.set(q.questionKey, mapped.id);
    }
    let paperDbId: string | null = null;
    if (data.paper !== null && data.paper !== undefined) {
      const p = data.paper as Record<string, unknown>;
      const source = typeof p['source'] === 'string' ? p['source'] : '';
      if (source !== '') {
        const existing = ctx.raw.prepare('SELECT id FROM papers WHERE source = ?').get(source) as
          | { id: string }
          | undefined;
        paperDbId = existing?.id ?? (typeof p['id'] === 'string' ? p['id'] : `restored-${randomUUID()}`);
        if (existing === undefined) {
          const now = Date.now();
          ctx.raw
            .prepare(
              `INSERT INTO papers (id, source, year, region, exam_type, variant, difficulty,
                question_count, image_question_count, chapters, pdf_file, source_url, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              paperDbId,
              source,
              typeof p['year'] === 'number' ? p['year'] : null,
              typeof p['region'] === 'string' ? p['region'] : '',
              typeof p['examType'] === 'string' ? p['examType'] : '',
              typeof p['variant'] === 'string' ? p['variant'] : '',
              typeof p['difficulty'] === 'number' ? p['difficulty'] : 0,
              typeof p['questionCount'] === 'number' ? p['questionCount'] : sessionQuestionIds.length,
              typeof p['imageQuestionCount'] === 'number' ? p['imageQuestionCount'] : 0,
              p['chapters'] === undefined || p['chapters'] === null
                ? null
                : typeof p['chapters'] === 'string'
                  ? p['chapters']
                  : JSON.stringify(p['chapters']),
              typeof p['pdfFile'] === 'string' ? p['pdfFile'] : null,
              typeof p['sourceUrl'] === 'string' ? p['sourceUrl'] : null,
              now,
              now
            );
        }
        if (paperDbId !== null) {
          sessionQuestionIds.forEach((qid, index) => {
            ctx.raw
              .prepare(
                `INSERT OR IGNORE INTO paper_questions (paper_id, question_id, section_index, question_number)
                 VALUES (?, ?, 0, ?)`
              )
              .run(paperDbId, qid, index + 1);
          });
        }
      }
    }
    const existingSession = ctx.raw
      .prepare('SELECT id FROM practice_sessions WHERE id = ?')
      .get(data.session.id) as { id: string } | undefined;
    if (existingSession === undefined) {
      ctx.raw
        .prepare(
          `INSERT INTO practice_sessions
            (id, mode, title, paper_config, question_ids, started_at, finished_at,
             total_questions, answered_count, correct_count, total_time_seconds,
             duration_seconds, study_mode, grading_mode, last_active_at,
             paused_total_ms, paused_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          data.session.id,
          data.session.mode,
          data.session.title,
          data.session.paperConfig === null ? null : JSON.stringify(data.session.paperConfig),
          JSON.stringify(sessionQuestionIds),
          data.session.startedAt,
          data.session.finishedAt,
          data.session.totalQuestions,
          data.session.answeredCount,
          data.session.correctCount,
          data.session.totalTimeSeconds,
          data.session.durationSeconds,
          0,
          data.session.gradingMode ?? 'immediate',
          typeof data.session.lastActiveAt === 'number' ? data.session.lastActiveAt : null,
          typeof data.session.pausedTotalMs === 'number' ? data.session.pausedTotalMs : 0,
          typeof data.session.pausedAt === 'number' ? data.session.pausedAt : null
        );
      importedSessions += 1;
    }
    for (const answer of data.answers ?? []) {
      const qid = keyToId.get(answer.questionKey) ?? answer.questionId;
      if (qid === undefined) continue;
      const exists = ctx.raw
        .prepare('SELECT id FROM answer_records WHERE session_id = ? AND question_id = ?')
        .get(data.session.id, qid) as { id: string } | undefined;
      if (exists !== undefined) continue;
      ctx.raw
        .prepare(
          `INSERT INTO answer_records
            (id, session_id, question_id, user_answer, is_correct, time_spent_seconds,
             error_reason_tag, marked_uncertain, marked_favorite, redo_count, last_redo_at,
             answered_at, graded_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          answer.recordId || randomUUID(),
          data.session.id,
          qid,
          answer.userAnswer === null ? null : JSON.stringify(answer.userAnswer),
          answer.isCorrect === null ? null : answer.isCorrect ? 1 : 0,
          answer.timeSpentSeconds,
          answer.errorReasonTag,
          answer.markedUncertain ? 1 : 0,
          answer.markedFavorite ? 1 : 0,
          answer.redoCount,
          answer.lastRedoAt,
          answer.answeredAt,
          answer.gradedAt
        );
      importedAnswers += 1;
    }
  }
  return { sessions: importedSessions, answers: importedAnswers };
}

function importNotes(ctx: DbContext, root: string): { notes: number; flags: number } {
  let notes = 0;
  let flags = 0;
  for (const name of ['question.json', 'other.json']) {
    const file = path.join(root, 'notes', name);
    if (!existsSync(file)) continue;
    const data = JSON.parse(readFileSync(file, 'utf8')) as {
      notes?: Array<Record<string, unknown>>;
    };
    for (const note of data.notes ?? []) {
      const targetType = String(note['targetType'] ?? 'free') as NoteTargetType;
      let targetId = typeof note['targetId'] === 'string' ? note['targetId'] : null;
      const snapshot = note['question'] as QuestionSnapshot | null | undefined;
      if (targetType === 'question' && snapshot !== null && snapshot !== undefined) {
        const mapped = mappedQuestion(ctx, snapshot, targetId ?? undefined);
        if (mapped !== null) targetId = mapped.id;
      }
      const id = typeof note['id'] === 'string' ? note['id'] : randomUUID();
      const exists = ctx.raw.prepare('SELECT id FROM notes WHERE id = ?').get(id) as { id: string } | undefined;
      if (exists === undefined) {
        ctx.raw
          .prepare(
            `INSERT INTO notes (id, target_type, target_id, title, content_markdown, content_json, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            id,
            targetType,
            targetId,
            String(note['title'] ?? ''),
            String(note['content'] ?? ''),
            note['contentJson'] === undefined ? null : String(note['contentJson']),
            Number(note['createdAt'] ?? Date.now()),
            Number(note['updatedAt'] ?? Date.now())
          );
        notes += 1;
      }
      if (ctx.ftsAvailable) {
        syncNoteFts(ctx.raw, id, String(note['title'] ?? ''), String(note['content'] ?? ''));
      }
    }
  }
  const flagsItems = readCollectionItems(root, 'flags', 'flags') as Array<Record<string, unknown>>;
  for (const flag of flagsItems) {
    const snapshot = flag['question'] as QuestionSnapshot | null | undefined;
    if (snapshot === null || snapshot === undefined) continue;
    const mapped = mappedQuestion(ctx, snapshot, snapshot.id);
    if (mapped === null) continue;
    const now = Date.now();
    ctx.raw
      .prepare(
        `INSERT INTO question_latest_flags
          (question_id, marked_favorite, marked_uncertain, favorite_at, uncertain_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(question_id) DO UPDATE SET
           marked_favorite = excluded.marked_favorite,
           marked_uncertain = excluded.marked_uncertain,
           favorite_at = excluded.favorite_at,
           uncertain_at = excluded.uncertain_at,
           updated_at = excluded.updated_at`
      )
      .run(
        mapped.id,
        flag['favorite'] === true ? 1 : 0,
        flag['uncertain'] === true ? 1 : 0,
        typeof flag['favoriteAt'] === 'number' ? flag['favoriteAt'] : null,
        typeof flag['uncertainAt'] === 'number' ? flag['uncertainAt'] : null,
        typeof flag['updatedAt'] === 'number' ? flag['updatedAt'] : now
      );
    flags += 1;
  }
  return { notes, flags };
}

function importSimpleTables(ctx: DbContext, root: string): void {
  const settingsFile = path.join(root, 'settings.json');
  if (existsSync(settingsFile)) {
    const data = JSON.parse(readFileSync(settingsFile, 'utf8')) as { kv?: Record<string, string> };
    for (const [key, value] of Object.entries(data.kv ?? {})) {
      if (/(token|secret|api[._-]?key|password|source\.index|source\.provenance|content\.pack)/i.test(key)) {
        continue;
      }
      ctx.raw
        .prepare(
          `INSERT INTO app_kv (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
        )
        .run(key, value, Date.now());
    }
  }
  const goalsFile = path.join(root, 'goals.json');
  if (existsSync(goalsFile)) {
    const data = JSON.parse(readFileSync(goalsFile, 'utf8')) as { items?: Array<Record<string, unknown>> };
    for (const row of data.items ?? []) {
      ctx.raw
        .prepare(
          `INSERT INTO study_goals (id, target_score, module_targets, exam_date, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             target_score = excluded.target_score,
             module_targets = excluded.module_targets,
             exam_date = excluded.exam_date,
             updated_at = excluded.updated_at`
        )
        .run(
          String(row['id'] ?? 'default'),
          Number(row['targetScore'] ?? 70),
          JSON.stringify(row['moduleTargets'] ?? {}),
          typeof row['examDate'] === 'number' ? row['examDate'] : null,
          Number(row['createdAt'] ?? Date.now()),
          Number(row['updatedAt'] ?? Date.now())
        );
    }
  }
  const drillsFile = path.join(root, 'drills.json');
  if (existsSync(drillsFile)) {
    const data = JSON.parse(readFileSync(drillsFile, 'utf8')) as {
      items?: Array<Record<string, unknown>>;
      questions?: QuestionSnapshot[];
    };
    const byId = new Map<string, QuestionSnapshot>();
    for (const question of data.questions ?? []) {
      byId.set(question.id, question);
      byId.set(question.questionKey, question);
    }
    const mapDrillQuestion = (questionId: string): string | null => {
      const snapshot = byId.get(questionId);
      if (snapshot !== undefined) return mappedQuestion(ctx, snapshot, questionId)?.id ?? null;
      return mappedQuestion(ctx, undefined, questionId)?.id ?? null;
    };
    for (const row of data.items ?? []) {
      const sourceIds = Array.isArray(row['questionIds'])
        ? row['questionIds'].filter((id): id is string => typeof id === 'string')
        : [];
      const mappedIds = [
        ...new Set(
          sourceIds
            .map((id) => mapDrillQuestion(id))
            .filter((id): id is string => id !== null)
        )
      ];
      ctx.raw
        .prepare(
          `INSERT INTO special_drills
            (id, title, target_module, target_tags, question_ids, generated_by, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             title = excluded.title, target_module = excluded.target_module,
             target_tags = excluded.target_tags, question_ids = excluded.question_ids,
             generated_by = excluded.generated_by, status = excluded.status`
        )
        .run(
          String(row['id']),
          String(row['title'] ?? ''),
          row['targetModule'] ?? null,
          JSON.stringify(row['targetTags'] ?? []),
          JSON.stringify(mappedIds),
          String(row['generatedBy'] ?? 'manual'),
          String(row['status'] ?? 'pending'),
          Number(row['createdAt'] ?? Date.now())
        );
    }
  }
  const essaysFile = path.join(root, 'essay-drafts.json');
  if (existsSync(essaysFile)) {
    const data = JSON.parse(readFileSync(essaysFile, 'utf8')) as {
      items?: Array<Record<string, unknown>>;
      questions?: QuestionSnapshot[];
    };
    const byId = new Map<string, QuestionSnapshot>();
    for (const question of data.questions ?? []) {
      byId.set(question.id, question);
      byId.set(question.questionKey, question);
    }
    for (const row of data.items ?? []) {
      const questionId = typeof row['questionId'] === 'string' ? row['questionId'] : undefined;
      if (questionId === undefined) continue;
      const snapshot = byId.get(questionId);
      const mapped =
        snapshot !== undefined
          ? mappedQuestion(ctx, snapshot, questionId)
          : mappedQuestion(ctx, undefined, questionId);
      if (mapped === null) continue;
      ctx.raw
        .prepare(
          `INSERT OR IGNORE INTO essay_drafts
            (id, question_id, draft_content, ai_feedback, self_assessment_score, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(
          String(row['id']),
          mapped.id,
          String(row['draftContent'] ?? ''),
          row['aiFeedback'] === null || row['aiFeedback'] === undefined
            ? null
            : String(row['aiFeedback']),
          typeof row['selfAssessmentScore'] === 'number' ? row['selfAssessmentScore'] : null,
          Number(row['createdAt'] ?? Date.now())
        );
    }
  }
  for (const row of readCollectionItems(root, 'stats-snapshots') as Array<Record<string, unknown>>) {
      ctx.raw
        .prepare(
          `INSERT OR IGNORE INTO stats_snapshots
            (id, kind, score_estimate, total_answers, total_correct, session_id, session_score,
             module_vector, captured_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          String(row['id']),
          String(row['kind'] ?? 'session_end'),
          Number(row['scoreEstimate'] ?? 0),
          Number(row['totalAnswers'] ?? 0),
          Number(row['totalCorrect'] ?? 0),
          row['sessionId'] ?? null,
          row['sessionScore'] ?? null,
          JSON.stringify(row['moduleVector'] ?? {}),
          Number(row['capturedAt'] ?? Date.now())
        );
  }
  for (const row of readCollectionItems(root, 'import-batches') as Array<Record<string, unknown>>) {
      ctx.raw
        .prepare(
          `INSERT OR IGNORE INTO import_batches
            (id, source_file, strategy, format, total_rows, imported, skipped, overwritten,
             kept, failed_count, started_at, finished_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          String(row['id']),
          String(row['sourceFile'] ?? ''),
          String(row['strategy'] ?? 'skip'),
          String(row['format'] ?? 'json'),
          Number(row['totalRows'] ?? 0),
          Number(row['imported'] ?? 0),
          Number(row['skipped'] ?? 0),
          Number(row['overwritten'] ?? 0),
          Number(row['kept'] ?? 0),
          Number(row['failedCount'] ?? 0),
          Number(row['startedAt'] ?? Date.now()),
          row['finishedAt'] === null || row['finishedAt'] === undefined
            ? null
            : Number(row['finishedAt'])
        );
  }
  const wrongOverridesFile = path.join(root, 'wrong-book-overrides.json');
  if (existsSync(wrongOverridesFile)) {
    const data = JSON.parse(readFileSync(wrongOverridesFile, 'utf8')) as {
      items?: Array<Record<string, unknown>>;
    };
    for (const row of data.items ?? []) {
      const questionId = typeof row['questionId'] === 'string' ? row['questionId'] : '';
      const state = row['state'] === 'kept' || row['state'] === 'removed' ? row['state'] : null;
      if (questionId === '' || state === null) continue;
      ctx.raw
        .prepare(
          `INSERT INTO wrong_book_overrides (question_id, state, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(question_id) DO UPDATE SET
             state = excluded.state,
             updated_at = excluded.updated_at`
        )
        .run(questionId, state, Number(row['updatedAt'] ?? Date.now()));
    }
  }
  for (const row of readCollectionItems(root, 'ai-analyses') as Array<Record<string, unknown>>) {
      ctx.raw
        .prepare(
          `INSERT OR IGNORE INTO ai_analyses
            (id, scope, input_snapshot, output_markdown, model_used, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(
          String(row['id']),
          String(row['scope'] ?? 'weakness'),
          JSON.stringify(row['inputSnapshot'] ?? {}),
          String(row['outputMarkdown'] ?? ''),
          String(row['modelUsed'] ?? ''),
          Number(row['createdAt'] ?? Date.now())
        );
  }
}

/* ============================== 运行期增量导出 ============================== */

/** 当前数据库的个人数据计数；完整导出和增量导出共用，保证 manifest 计数一致。 */
function collectUserDataCounts(ctx: DbContext): Record<string, number> {
  const count = (sql: string): number => (ctx.raw.prepare(sql).get() as { c: number }).c;
  return {
    sessions: count('SELECT COUNT(*) AS c FROM practice_sessions'),
    answers: count('SELECT COUNT(*) AS c FROM answer_records'),
    notes: count('SELECT COUNT(*) AS c FROM notes'),
    flags: count('SELECT COUNT(*) AS c FROM question_latest_flags'),
    manualQuestions: count(
      `SELECT COUNT(*) AS c FROM questions
       WHERE import_batch_id IS NULL
          OR import_batch_id NOT IN (
            SELECT id FROM import_batches
            WHERE source_file LIKE 'content-pack:%'
               OR source_file LIKE 'source-library:%'
               OR source_file LIKE 'source-compose:%'
          )`
    ),
    questionEdits: count(
      'SELECT COUNT(*) AS c FROM questions WHERE import_batch_id IS NOT NULL AND updated_at > created_at'
    ),
    tags: count(
      'SELECT (SELECT COUNT(*) FROM tags) + (SELECT COUNT(*) FROM question_tags) AS c'
    ),
    settings: (
      ctx.raw.prepare('SELECT key FROM app_kv').all() as Array<{ key: string }>
    ).filter(
      (row) =>
        !/(token|secret|api[._-]?key|password|source\.index|source\.provenance|content\.pack)/i.test(
          row.key
        )
    ).length,
    goals: count('SELECT COUNT(*) AS c FROM study_goals'),
    drills: count('SELECT COUNT(*) AS c FROM special_drills'),
    essays: count('SELECT COUNT(*) AS c FROM essay_drafts'),
    stats: count('SELECT COUNT(*) AS c FROM stats_snapshots'),
    analyses: count('SELECT COUNT(*) AS c FROM ai_analyses'),
    batches: count('SELECT COUNT(*) AS c FROM import_batches'),
    wrongOverrides: count('SELECT COUNT(*) AS c FROM wrong_book_overrides')
  };
}

/** 按集合名执行对应的导出（增量导出用）。 */
function exportCollectionByName(ctx: DbContext, root: string, name: UserDataCollection): void {
  switch (name) {
    case 'notes':
      exportNotes(ctx, root);
      return;
    case 'flags':
      exportFlags(ctx, root);
      return;
    case 'settings':
      exportSettings(ctx, root);
      return;
    case 'goals':
      exportTable(
        ctx,
        root,
        'goals',
        `SELECT id, target_score AS targetScore, module_targets AS moduleTargets,
                exam_date AS examDate, created_at AS createdAt, updated_at AS updatedAt
         FROM study_goals`,
        (row) => ({ ...row, moduleTargets: parseStoredJson(row['moduleTargets'], {}) })
      );
      return;
    case 'drills':
      exportDrills(ctx, root);
      return;
    case 'essay-drafts':
      exportEssayDrafts(ctx, root);
      return;
    case 'stats-snapshots':
      exportTable(
        ctx,
        root,
        name,
        `SELECT id, kind, score_estimate AS scoreEstimate, total_answers AS totalAnswers,
                total_correct AS totalCorrect, session_id AS sessionId, session_score AS sessionScore,
                module_vector AS moduleVector, captured_at AS capturedAt
         FROM stats_snapshots`,
        (row) => ({ ...row, moduleVector: parseStoredJson(row['moduleVector'], {}) })
      );
      return;
    case 'ai-analyses':
      exportTable(
        ctx,
        root,
        name,
        `SELECT id, scope, input_snapshot AS inputSnapshot, output_markdown AS outputMarkdown,
                model_used AS modelUsed, created_at AS createdAt
         FROM ai_analyses`,
        (row) => ({ ...row, inputSnapshot: parseStoredJson(row['inputSnapshot'], {}) })
      );
      return;
    case 'import-batches':
      exportTable(
        ctx,
        root,
        name,
        `SELECT id, source_file AS sourceFile, format, strategy, total_rows AS totalRows,
                imported, skipped, overwritten, kept, failed_count AS failedCount,
                started_at AS startedAt, finished_at AS finishedAt
         FROM import_batches`
      );
      return;
    case 'questions':
      exportQuestions(ctx, root);
      exportQuestionEdits(ctx, root);
      return;
    case 'tags':
      exportTags(ctx, root);
      return;
    case 'wrong-book-overrides':
      exportTable(
        ctx,
        root,
        name,
        `SELECT question_id AS questionId, state, updated_at AS updatedAt
         FROM wrong_book_overrides ORDER BY updated_at ASC`
      );
      return;
  }
}

function manifestRel(root: string, file: string): string {
  return path.relative(root, file).replace(/\\/g, '/');
}

function addManifestEntry(manifest: UserDataManifest, root: string, file: string): void {
  if (!existsSync(file)) return;
  const st = statSync(file);
  if (!st.isFile() || !file.endsWith('.json')) return;
  const rel = manifestRel(root, file);
  if (rel === MANIFEST_FILE) return;
  manifest.files[rel] = { sha256: sha256File(file), bytes: st.size, count: 1 };
}

function addManifestTree(manifest: UserDataManifest, root: string, target: string): void {
  if (!existsSync(target)) return;
  const st = statSync(target);
  if (st.isFile()) {
    addManifestEntry(manifest, root, target);
    return;
  }
  if (!st.isDirectory()) return;
  for (const name of readdirSync(target)) addManifestTree(manifest, root, path.join(target, name));
}

function removeManifestPrefix(manifest: UserDataManifest, prefix: string): void {
  for (const key of Object.keys(manifest.files)) {
    if (key === prefix || key.startsWith(`${prefix}/`)) delete manifest.files[key];
  }
}

function removeManifestKey(manifest: UserDataManifest, key: string): void {
  delete manifest.files[key];
}

function sessionRowById(ctx: DbContext, id: string): SessionExportRow | undefined {
  return ctx.raw
    .prepare(
      `SELECT id, mode, title, paper_config AS paperConfig, question_ids AS questionIds,
              started_at AS startedAt, finished_at AS finishedAt, total_questions AS totalQuestions,
              answered_count AS answeredCount, correct_count AS correctCount,
              total_time_seconds AS totalTimeSeconds, duration_seconds AS durationSeconds,
              study_mode AS studyMode, grading_mode AS gradingMode,
              last_active_at AS lastActiveAt, paused_total_ms AS pausedTotalMs, paused_at AS pausedAt
       FROM practice_sessions WHERE id = ?`
    )
    .get(id) as SessionExportRow | undefined;
}

function writeSessionsIndex(ctx: DbContext, root: string): void {
  const rows = ctx.raw
    .prepare(
      `SELECT id, mode, title, started_at AS startedAt, finished_at AS finishedAt,
              grading_mode AS gradingMode, question_ids AS questionIds
       FROM practice_sessions ORDER BY started_at ASC`
    )
    .all() as Array<{
    id: string;
    mode: string;
    title: string;
    startedAt: number;
    finishedAt: number | null;
    gradingMode: 'immediate' | 'deferred';
    questionIds: string;
  }>;
  const index = rows.map((row) => {
    const name = safeName(row.id);
    const dirFile = path.join(root, 'sessions', name, 'session.json');
    const legacyFile = path.join(root, 'sessions', `${name}.json`);
    const file = existsSync(dirFile) ? `${name}/session.json` : existsSync(legacyFile) ? `${name}.json` : `${name}/session.json`;
    return {
      sessionId: row.id,
      file,
      mode: row.mode,
      title: row.title,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
      gradingMode: row.gradingMode,
      questionCount: parseJson<string[]>(row.questionIds, []).length,
      answerCount: (ctx.raw.prepare('SELECT COUNT(*) AS c FROM answer_records WHERE session_id = ?').get(row.id) as { c: number }).c,
      updatedAt: Date.now()
    };
  });
  writeJsonAtomic(path.join(root, 'sessions', 'index.json'), {
    format: 'gongkao-user-sessions-index',
    version: DOMAIN_VERSION,
    updatedAt: Date.now(),
    sessions: index
  });
}

function removeSessionFiles(root: string, id: string): void {
  const name = safeName(id);
  for (const target of [
    path.join(root, 'sessions', name),
    path.join(root, 'sessions', `${name}.json`)
  ]) {
    try {
      rmSync(target, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

function exportDirtyUserData(ctx: DbContext): UserDataExportReport {
  const root = rootDir();
  recoverUserDataRoot(root);
  const manifest = readManifest(root);
  if (manifest === null || dirtyAll || !existsSync(root)) {
    const report = exportAllUserData(ctx);
    clearDirtyScopes();
    return report;
  }
  // 旧版会话是 sessions/<id>.json；第一次增量导出先做一次全量格式迁移，
  // 之后才走“只重写变更场次”的快路径。
  const sessionsRoot = path.join(root, 'sessions');
  const hasLegacySessionFiles =
    existsSync(sessionsRoot) &&
    readdirSync(sessionsRoot).some((name) => name.endsWith('.json') && name !== 'index.json');
  if (hasLegacySessionFiles) {
    const report = exportAllUserData(ctx);
    clearDirtyScopes();
    return report;
  }

  let sessionsChanged = false;
  for (const id of deletedSessionIds) {
    removeSessionFiles(root, id);
    const name = safeName(id);
    removeManifestPrefix(manifest, `sessions/${name}`);
    removeManifestKey(manifest, `sessions/${name}.json`);
    sessionsChanged = true;
  }
  for (const id of dirtySessions) {
    const row = sessionRowById(ctx, id);
    const name = safeName(id);
    removeManifestPrefix(manifest, `sessions/${name}`);
    removeManifestKey(manifest, `sessions/${name}.json`);
    if (row === undefined) {
      removeSessionFiles(root, id);
    } else {
      const written = writeSessionDirectory(root, sessionJsonOf(ctx, row));
      for (const file of written.files) addManifestEntry(manifest, root, file);
    }
    sessionsChanged = true;
  }
  if (sessionsChanged) {
    writeSessionsIndex(ctx, root);
    removeManifestKey(manifest, 'sessions/index.json');
    addManifestEntry(manifest, root, path.join(root, 'sessions', 'index.json'));
  }

  for (const name of dirtyCollections) {
    exportCollectionByName(ctx, root, name);
    removeManifestPrefix(manifest, name);
    removeManifestKey(manifest, `${name}.json`);
    addManifestTree(manifest, root, path.join(root, name));
    addManifestEntry(manifest, root, path.join(root, `${name}.json`));
    // notes 的目录是 notes/；上面的 prefix 已覆盖。questions 同理。
  }

  const counts = collectUserDataCounts(ctx);
  const updatedAt = Date.now();
  const nextManifest: UserDataManifest = {
    ...manifest,
    updatedAt,
    complete: true,
    counts,
    files: manifest.files
  };
  const manifestPath = path.join(root, MANIFEST_FILE);
  writeJsonAtomic(manifestPath, nextManifest);
  writeDataRevision(ctx, updatedAt);
  clearDirtyScopes();
  userDataDirty = false;
  return {
    root,
    manifestPath,
    counts,
    files: Object.keys(nextManifest.files).length,
    bytes: Object.values(nextManifest.files).reduce((sum, file) => sum + file.bytes, 0),
    backupPath: null
  };
}

let scheduledExportTimer: ReturnType<typeof setTimeout> | null = null;
/** DB 中是否有尚未写入 user-data 的改动；close 时据此决定是否还要导出。 */
let userDataDirty = false;
const dirtySessions = new Set<string>();
const deletedSessionIds = new Set<string>();
const dirtyCollections = new Set<UserDataCollection>();
let dirtyAll = false;

function clearDirtyScopes(): void {
  dirtySessions.clear();
  deletedSessionIds.clear();
  dirtyCollections.clear();
  dirtyAll = false;
}

function recordDirtyHint(hint: UserDataDirtyHint | undefined): void {
  if (hint?.all === true) dirtyAll = true;
  for (const id of hint?.sessions ?? []) dirtySessions.add(id);
  for (const id of hint?.deletedSessions ?? []) {
    deletedSessionIds.add(id);
    dirtySessions.delete(id);
  }
  for (const name of hint?.collections ?? []) dirtyCollections.add(name);
}

export function markUserDataDirty(hint?: UserDataDirtyHint): void {
  userDataDirty = true;
  recordDirtyHint(hint ?? { all: true });
}

export function isUserDataDirty(): boolean {
  return userDataDirty;
}

/**
 * 交卷/作答/笔记/草稿等变更后合并一次后台导出。
 * 默认 1.5 秒防抖：用户连续答题时不会每题重写全部 JSON，但会在停顿后很快落盘，
 * 避免关闭应用时一次性导出大量数据。
 */
export function scheduleUserDataExport(
  ctx: DbContext,
  delayMs = 1500,
  hint?: UserDataDirtyHint
): void {
  userDataDirty = true;
  recordDirtyHint(hint ?? { all: true });
  if (scheduledExportTimer !== null) clearTimeout(scheduledExportTimer);
  scheduledExportTimer = setTimeout(() => {
    scheduledExportTimer = null;
    try {
      const report = exportDirtyUserData(ctx);
      console.log(
        `[user-data] 后台增量导出：sessions=${report.counts['sessions'] ?? 0} answers=${report.counts['answers'] ?? 0}`
      );
    } catch (error) {
      userDataDirty = true;
      console.warn('[user-data] 后台导出失败（关闭时会再次尝试）:', error);
    }
  }, delayMs);
  scheduledExportTimer.unref();
}

/** 关闭流程开始：立即执行尚未触发的后台导出，避免丢失最后一个防抖窗口。 */
export function flushScheduledUserDataExport(ctx: DbContext): void {
  if (scheduledExportTimer !== null) {
    clearTimeout(scheduledExportTimer);
    scheduledExportTimer = null;
  }
  if (!userDataDirty) return;
  try {
    exportDirtyUserData(ctx);
  } catch (error) {
    userDataDirty = true;
    throw error;
  }
}

/** 关闭流程开始时取消尚未触发的后台导出（保留兼容；正常关闭应使用 flush）。 */
export function cancelScheduledUserDataExport(): void {
  if (scheduledExportTimer !== null) {
    clearTimeout(scheduledExportTimer);
    scheduledExportTimer = null;
  }
}

/** 读取当前 user-data manifest 的计数（关闭确认框用，不重写文件）。 */
export function getManifestCounts(): Record<string, number> {
  const manifest = readManifest(rootDir());
  return manifest?.counts ?? {};
}

export function hasUserDataManifest(): boolean {
  return readManifest(rootDir()) !== null;
}

/** 从 user-data 全量导入。调用方应在 DB 为空或明确选择重建时调用。 */export function importAllUserData(
  ctx: DbContext,
  root: string = rootDir()
): UserDataImportReport {
  const manifest = readManifest(root);
  if (manifest === null) throw new Error('个人数据 manifest.json 不存在');
  if (manifest.format !== FORMAT) throw new Error('个人数据格式不匹配');
  if (manifest.formatVersion > FORMAT_VERSION) throw new Error('个人数据版本过高，请升级应用');
  const verification = verifyUserDataExport(root);
  if (!verification.ok) throw new Error(`个人数据校验失败：${verification.errors.slice(0, 3).join('；')}`);
  return ctx.raw.transaction(() => {
    importQuestionsAndTags(ctx, root);
    const sessions = importSessions(ctx, root);
    const notes = importNotes(ctx, root);
    importSimpleTables(ctx, root);
    // 物化表按 graded_at 口径重建（未交卷真题卷不进入错题/全局统计）。
    rebuildLatestOutcomes(ctx);
    writeDataRevision(ctx, manifest.updatedAt);
    return {
      root,
      sessions: sessions.sessions,
      answers: sessions.answers,
      notes: notes.notes,
      flags: notes.flags
    };
  })();
}

/** 启动时：DB 是空的就重建；DB 有数据但 user-data 更新时拒绝覆盖并报告冲突。 */
export function ensureUserDataReady(ctx: DbContext): UserDataReadyResult {
  const root = rootDir();
  recoverUserDataRoot(root);
  const manifest = readManifest(root);
  const sessionCount = (ctx.raw.prepare('SELECT COUNT(*) AS c FROM practice_sessions').get() as { c: number }).c;
  if (sessionCount === 0) {
    if (manifest === null) {
      if (hasAnyExistingUserData(root)) {
        return {
          action: 'failed',
          detail: 'user-data 已有个人数据但缺少可用的 manifest.json，已拒绝空库导出'
        };
      }
      return { action: 'none' };
    }
    try {
      const result = importAllUserData(ctx, root);
      return { action: 'imported', detail: `sessions=${result.sessions}, answers=${result.answers}` };
    } catch (error) {
      return { action: 'failed', detail: `导入失败：${String(error)}` };
    }
  }

  if (manifest !== null) {
    const dbRev = readDataRevision(ctx);
    const dbCounts = {
      sessions: sessionCount,
      answers: (ctx.raw.prepare('SELECT COUNT(*) AS c FROM answer_records').get() as { c: number }).c,
      notes: (ctx.raw.prepare('SELECT COUNT(*) AS c FROM notes').get() as { c: number }).c
    };
    const manifestHasMore =
      ((manifest.counts?.['sessions'] ?? 0) > dbCounts.sessions) ||
      ((manifest.counts?.['answers'] ?? 0) > dbCounts.answers) ||
      ((manifest.counts?.['notes'] ?? 0) > dbCounts.notes);
    if (manifest.updatedAt > dbRev && manifestHasMore) {
      return {
        action: 'conflict',
        detail: `user-data 更新于 ${new Date(manifest.updatedAt).toLocaleString()}，当前数据库较旧；已停止自动导出`
      };
    }
  }

  // 启动阶段不阻塞窗口：缓存已有数据时先使用 SQLite，后台/关闭时再导出。
  return { action: 'none', detail: '缓存已有数据，稍后后台导出' };
}