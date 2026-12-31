/**
 * services/dbRestore.ts — 从备份文件安全恢复数据库（纯文件 / 连接操作，不依赖 Electron）。
 *
 * 安全顺序（S-7）：
 * 1. 在独立连接上校验备份（quick_check + 核心表/列 + 外键 + 可查询），任何失败都不碰当前库；
 * 2. 用 `VACUUM INTO` 把备份（含其 -wal 中尚未检查点的数据）物化为同目录暂存库并校验；
 * 3. 在关闭当前连接**之前**用 `VACUUM INTO` 给当前库做安全快照（含 WAL 中已提交数据；
 *    当前库损坏时退化为原样复制主库 + -wal/-shm），失败则不改动当前库直接取消；
 * 4. closeDb 纳入 try；清理 -wal/-shm；对暂存库 fsync 后用同卷 renameSync 原子替换当前库
 *    （Windows 上 renameSync 走 MoveFileExW(REPLACE_EXISTING)，目标被占用时短暂重试）；
 * 5. 重新打开并做轻量查询，写入「冲突待确认」状态（S-6）并删除 userdata.rev；
 *    失败时用安全副本原子回滚并重新打开；
 * 6. 成功后**保留**安全副本（.before-restore-<ts>）到下次启动对账 / 冲突解除（S-6）。
 *
 * 启动对账：reconcileRestoreArtifacts 清理崩溃残留的 staging、只保留最新安全副本；
 * 当前库缺失/损坏且安全副本可用时自动还原；当前库健康且无冲突时清理旧安全副本。
 */
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync
} from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { SCHEMA_VERSION, closeDb, getDb, openSqlite, type DbContext } from '@main/db/client';
import { USER_DATA_CONFLICT_KEY, writeUserDataConflict } from './userDataConflict';

/** 备份必须具备的核心表（缺任意一张都视为非本应用备份） */
const REQUIRED_TABLES = ['questions', 'practice_sessions', 'answer_records', 'notes'] as const;

/**
 * 核心表必须存在的列。
 * 只检查表名不够：结构不兼容的库（同名表缺列）能通过 quick_check 与 COUNT(*)，
 * 恢复后会在第一次业务查询时崩溃，而那时当前库已经被覆盖。
 */
const REQUIRED_COLUMNS: Record<(typeof REQUIRED_TABLES)[number], readonly string[]> = {
  questions: ['id', 'type', 'stem', 'correct_answer', 'module', 'fingerprint'],
  practice_sessions: ['id', 'mode', 'question_ids', 'started_at'],
  answer_records: ['id', 'session_id', 'question_id', 'user_answer', 'is_correct', 'answered_at'],
  notes: ['id', 'target_type', 'title', 'content_markdown']
};

/** 可读的业务校验错误（与底层 SQLite 原生报错区分） */
class BackupValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackupValidationError';
  }
}

export interface RestoreResult {
  restored: true;
  dbPath: string;
}

export interface RestoreOptions {
  /** 恢复成功后写入的冲突原因（默认 db-restore） */
  conflictReason?: 'db-restore' | 'recovery-restore';
}

/** 安全副本类型：vacuum=单文件一致快照；raw=原样复制主库（含 -wal/-shm 伴生）；none=恢复前无库 */
type SafetyKind = 'vacuum' | 'raw' | 'none' | 'failed';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 在独立连接上校验备份文件，不触碰当前数据库。
 * 抛出的错误均为可读中文；调用方无需关心 SQLite 原生错误细节。
 */
export function validateBackupFile(backupPath: string): void {
  if (!existsSync(backupPath)) {
    throw new BackupValidationError('备份文件不存在或无法访问');
  }

  let raw: ReturnType<typeof openSqlite> | null = null;
  try {
    try {
      raw = openSqlite(backupPath);
    } catch {
      // 非 SQLite 文件（如纯文本）在打开或首次读取时才报错
      throw new BackupValidationError('备份文件已损坏或不是有效的公考小究备份');
    }

    const check = raw.pragma('quick_check', { simple: true });
    if (typeof check !== 'string' || check.toLowerCase() !== 'ok') {
      throw new BackupValidationError('备份文件已损坏（完整性检查未通过）');
    }

    const version = raw.pragma('user_version', { simple: true });
    // P2-71：双向校验版本 —— 过高拒绝升级应用；负数/非法值拒绝（0..3 为迁移框架前的旧库，
    // 恢复后由 getDb 依次跑幂等迁移；源备份文件本身不改动，迁移前当前库也有安全副本）。
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 0) {
      throw new BackupValidationError(`备份数据库版本号非法（user_version=${String(version)}）`);
    }
    if (version > SCHEMA_VERSION) {
      throw new BackupValidationError(
        `备份来自更新版本的应用（数据库版本 ${version} > 当前 ${SCHEMA_VERSION}），请升级应用后再恢复`
      );
    }

    const placeholders = REQUIRED_TABLES.map(() => '?').join(', ');
    const rows = raw
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${placeholders})`)
      .all(...REQUIRED_TABLES) as Array<{ name: string }>;
    const found = new Set(rows.map((row) => row.name));
    const missing = REQUIRED_TABLES.filter((table) => !found.has(table));
    if (missing.length > 0) {
      throw new BackupValidationError(
        `不是有效的公考小究备份（缺少核心表：${missing.join('、')}）`
      );
    }

    for (const table of REQUIRED_TABLES) {
      const columns = raw.pragma(`table_info(${table})`) as Array<{ name: string }>;
      const names = new Set(columns.map((column) => column.name));
      const missingColumns = REQUIRED_COLUMNS[table].filter((column) => !names.has(column));
      if (missingColumns.length > 0) {
        throw new BackupValidationError(
          `备份结构不兼容（${table} 缺少列：${missingColumns.join('、')}）`
        );
      }
    }

    // 外键一致性：结构完整但引用悬空的库（导入中断/手工改表）恢复后会让错题本、统计出现幽灵数据。
    const foreignKeyViolations = raw.pragma('foreign_key_check') as unknown[];
    if (Array.isArray(foreignKeyViolations) && foreignKeyViolations.length > 0) {
      throw new BackupValidationError(
        `备份存在 ${foreignKeyViolations.length} 处外键不一致，已拒绝恢复以保护现有数据`
      );
    }

    // 核心表可实际查询，排除「表名/列名存在但结构损坏」的情况
    raw.prepare('SELECT id FROM questions LIMIT 1').get();
  } catch (error) {
    if (error instanceof BackupValidationError) throw error;
    throw new BackupValidationError('备份文件已损坏或不是有效的公考小究备份');
  } finally {
    if (raw !== null) {
      try {
        raw.close();
      } catch {
        // 关闭失败不影响校验结论
      }
    }
  }
}

/** SQL 字符串字面量转义（VACUUM INTO 不能用普通绑定参数） */
function sqlStringLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * 把备份物化为新的独立数据库文件。
 *
 * 不能只 copyFileSync 主文件：备份若处于 WAL 模式且 -wal 里还有未检查点的提交，
 * 只复制主文件会丢掉最后一段数据。`VACUUM INTO` 通过 SQLite 自身读取完整快照，
 * 同时把数据整理成单文件、无 -wal 依赖。
 */
function materializeBackup(backupPath: string, stagingPath: string): void {
  rmSync(stagingPath, { force: true });
  let raw: ReturnType<typeof openSqlite> | null = null;
  try {
    raw = openSqlite(backupPath);
    raw.exec(`VACUUM INTO ${sqlStringLiteral(stagingPath)}`);
  } finally {
    if (raw !== null) {
      try {
        raw.close();
      } catch {
        // 关闭失败不影响物化结果
      }
    }
  }
}

/** 尽量把文件内容刷到磁盘（失败只告警，不阻断 rename 原子替换）。 */
function fsyncFile(file: string): void {
  let fd: number | null = null;
  try {
    fd = openSync(file, 'r+');
    fsyncSync(fd);
  } catch (error) {
    console.warn('[restore] fsync 失败（继续 rename 原子替换）:', file, error);
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * 原子替换：renameSync 同卷覆盖目标文件（Windows 上是 MoveFileExW(REPLACE_EXISTING)）。
 * 目标被杀毒/索引器短暂占用时重试几次；绝不退回 copyFileSync 直接覆盖（会留下半截库）。
 */
function renameWithRetry(from: string, to: string): void {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      lastError = error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') break;
      if (attempt < 2) sleepSync(60 * (attempt + 1));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function removeWithCompanions(basePath: string): void {
  for (const file of [basePath, `${basePath}-wal`, `${basePath}-shm`]) {
    try {
      rmSync(file, { force: true });
    } catch {
      // ignore
    }
  }
}

/**
 * 在关闭当前连接之前给当前库做安全快照。
 * - 正常路径：`VACUUM INTO` 生成单文件一致快照（包含 -wal 中已提交数据）；
 * - 当前库损坏等导致 VACUUM 失败：退化为原样复制主库 + -wal/-shm（保留原始现场，好过没有）；
 * - 连复制都失败（磁盘满/被占用）：返回 failed，调用方取消恢复、不改动当前库。
 */
function createSafetySnapshot(
  currentPath: string,
  safetyPath: string,
  liveRaw?: Database.Database
): SafetyKind {
  rmSync(safetyPath, { force: true });
  rmSync(`${safetyPath}-wal`, { force: true });
  rmSync(`${safetyPath}-shm`, { force: true });
  try {
    if (liveRaw !== undefined && liveRaw.open) {
      liveRaw.exec(`VACUUM INTO ${sqlStringLiteral(safetyPath)}`);
    } else {
      const raw = openSqlite(currentPath);
      try {
        raw.exec(`VACUUM INTO ${sqlStringLiteral(safetyPath)}`);
      } finally {
        try {
          raw.close();
        } catch {
          // ignore
        }
      }
    }
    return 'vacuum';
  } catch (vacuumError) {
    try {
      rmSync(safetyPath, { force: true });
      copyFileSync(currentPath, safetyPath);
      if (existsSync(`${currentPath}-wal`)) copyFileSync(`${currentPath}-wal`, `${safetyPath}-wal`);
      if (existsSync(`${currentPath}-shm`)) copyFileSync(`${currentPath}-shm`, `${safetyPath}-shm`);
      return 'raw';
    } catch {
      removeWithCompanions(safetyPath);
      console.warn('[restore] 无法创建恢复前安全副本:', vacuumError);
      return 'failed';
    }
  }
}

/** 回滚：把安全副本用 tmp + fsync + rename 原子写回并用 getDb 重新打开验证。 */
function rollbackFromSafetyCopy(
  currentPath: string,
  safetyPath: string,
  kind: SafetyKind,
  walPath: string,
  shmPath: string
): boolean {
  let tmp: string | null = null;
  try {
    closeDb();
    rmSync(walPath, { force: true });
    rmSync(shmPath, { force: true });
    if (kind !== 'none') {
      tmp = `${currentPath}.restore-rollback-${process.pid}-${Date.now()}`;
      rmSync(tmp, { force: true });
      copyFileSync(safetyPath, tmp);
      fsyncFile(tmp);
      renameWithRetry(tmp, currentPath);
      tmp = null;
      if (kind === 'raw') {
        if (existsSync(`${safetyPath}-wal`)) copyFileSync(`${safetyPath}-wal`, walPath);
        if (existsSync(`${safetyPath}-shm`)) copyFileSync(`${safetyPath}-shm`, shmPath);
      }
    } else {
      // 恢复前没有当前库：清掉失败的半成品，让 getDb 重新建空库
      rmSync(currentPath, { force: true });
    }
    const reopened = getDb();
    reopened.raw.prepare('SELECT COUNT(*) FROM questions').get();
    if (kind !== 'none') {
      try {
        removeWithCompanions(safetyPath);
      } catch {
        // 副本清理失败不影响回滚成功
      }
    }
    return true;
  } catch (error) {
    console.warn('[restore] 回滚失败:', error);
    if (tmp !== null) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // ignore
      }
    }
    return false;
  }
}

/**
 * 用备份文件覆盖当前数据库。
 *
 * @param current 当前数据库上下文（dbPath 必传；raw 可选，用于恢复前在线安全快照）
 * @param backupPath 已存在的备份文件路径
 * @param options 恢复成功后写入的冲突原因（S-6）
 */
export function restoreDatabaseFromFile(
  current: Pick<DbContext, 'dbPath'> & { raw?: DbContext['raw'] | undefined },
  backupPath: string,
  options: RestoreOptions = {}
): RestoreResult {
  const currentPath = current.dbPath;
  const backupResolved = path.resolve(backupPath);

  if (path.resolve(currentPath) === backupResolved) {
    throw new Error('备份文件不能是当前正在使用的数据库');
  }

  // 第一步必须在关闭当前库之前完成：非法备份不会影响现有数据
  validateBackupFile(backupPath);

  const walPath = `${currentPath}-wal`;
  const shmPath = `${currentPath}-shm`;
  const stamp = Date.now();
  const safetyPath = `${currentPath}.before-restore-${stamp}`;
  const stagingPath = `${currentPath}.restore-staging-${stamp}`;

  // 物化备份同样在关闭当前库之前完成：磁盘不足等失败不会让应用处于无库状态。
  try {
    materializeBackup(backupResolved, stagingPath);
    validateBackupFile(stagingPath);
  } catch (error) {
    rmSync(stagingPath, { force: true });
    throw new Error(
      error instanceof BackupValidationError
        ? error.message
        : `备份文件无法读取（可能被占用）：${errorMessage(error)}`
    );
  }

  // 安全快照必须在 closeDb 之前做：此时连接仍打开，VACUUM INTO 能读到含 WAL 的一致快照；
  // 失败时直接取消恢复，当前库与连接原样保留。
  const safetyKind: SafetyKind = existsSync(currentPath)
    ? createSafetySnapshot(currentPath, safetyPath, current.raw)
    : 'none';
  if (safetyKind === 'failed') {
    rmSync(stagingPath, { force: true });
    throw new Error(
      '无法创建恢复前的安全副本（磁盘空间不足或文件被占用），已取消恢复，当前数据未改动'
    );
  }

  try {
    try {
      closeDb();
    } catch (error) {
      throw new Error(`关闭数据库连接失败：${errorMessage(error)}`);
    }
    // 备份的 -wal / -shm 不复制；暂存库已经是 VACUUM 后的单文件快照
    rmSync(walPath, { force: true });
    rmSync(shmPath, { force: true });
    fsyncFile(stagingPath);
    renameWithRetry(stagingPath, currentPath);
  } catch (error) {
    const message = errorMessage(error);
    rmSync(stagingPath, { force: true });
    const rolledBack = rollbackFromSafetyCopy(currentPath, safetyPath, safetyKind, walPath, shmPath);
    throw new Error(
      rolledBack
        ? `恢复失败：${message}；已回滚到恢复前的数据`
        : `恢复失败：${message}；回滚失败，恢复前副本保留在 ${safetyPath}`
    );
  }

  try {
    // getDb 会执行幂等建表 / 列迁移 / 版本迁移（旧备份自动升级）
    const reopened = getDb();
    const row = reopened.raw.prepare('SELECT COUNT(*) AS c FROM questions').get() as
      | { c: number }
      | undefined;
    if (row === undefined) {
      throw new Error('恢复后数据库无法读取题目数据');
    }

    // S-6：恢复的是 SQLite 缓存，不代表桌面 user-data 真源也跟着回退。
    // 删掉版本标记并强制进入「冲突待确认」状态：此后所有自动导出一律拒绝，
    // 直到用户在界面显式选择「用桌面 JSON 覆盖当前库」或「用当前库覆盖桌面 JSON」。
    try {
      reopened.raw.prepare("DELETE FROM data_meta WHERE key = 'userdata.rev'").run();
      writeUserDataConflict(reopened, {
        reason: options.conflictReason ?? 'db-restore',
        at: Date.now(),
        detail: `已从备份恢复数据库（${path.basename(backupPath)}）`
      });
    } catch (error) {
      console.warn('[restore] 写入恢复冲突标记失败（下次启动将按版本不一致检测）:', error);
    }
    // 安全副本保留到下次启动对账 / 冲突解除（S-7）。
    return { restored: true, dbPath: reopened.dbPath };
  } catch (error) {
    const message = errorMessage(error);
    closeDb();
    const rolledBack = rollbackFromSafetyCopy(currentPath, safetyPath, safetyKind, walPath, shmPath);
    throw new Error(
      rolledBack
        ? `恢复失败：${message}；已回滚到恢复前的数据`
        : `恢复失败：${message}；回滚失败，恢复前副本保留在 ${safetyPath}`
    );
  } finally {
    rmSync(stagingPath, { force: true });
  }
}

/* ============================== 启动对账 / 安全副本清理（S-7） ============================== */

export type RestoreReconcileAction = 'none' | 'restored-safety-copy' | 'cleaned' | 'kept';

export interface RestoreReconcileResult {
  action: RestoreReconcileAction;
  detail?: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isQuickCheckOk(file: string): boolean {
  let raw: ReturnType<typeof openSqlite> | null = null;
  try {
    raw = openSqlite(file);
    const check = raw.pragma('quick_check', { simple: true });
    return typeof check === 'string' && check.toLowerCase() === 'ok';
  } catch {
    return false;
  } finally {
    if (raw !== null) {
      try {
        raw.close();
      } catch {
        // ignore
      }
    }
  }
}

function isUsableBackup(file: string): boolean {
  try {
    validateBackupFile(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * 启动对账（在 probeDatabaseHealth/getDb 之前调用，不创建/迁移数据库）：
 * 1. 清理崩溃残留的 .restore-staging-* / .restore-rollback-*；
 * 2. 安全副本 .before-restore-*（含 -wal/-shm 伴生）只保留最新一个；
 * 3. 当前库缺失或 quick_check 不通过，且安全副本可用 → 原子写回（restored-safety-copy）；
 * 4. 当前库健康：存在待确认冲突 → 保留安全副本（kept）；无冲突 → 清理（cleaned）。
 */
export function reconcileRestoreArtifacts(dbPath: string): RestoreReconcileResult {
  const dir = path.dirname(dbPath);
  const base = path.basename(dbPath);
  if (!existsSync(dir)) return { action: 'none' };

  // 1) 崩溃残留的临时文件
  for (const name of readdirSync(dir)) {
    if (name.startsWith(`${base}.restore-staging-`) || name.startsWith(`${base}.restore-rollback-`)) {
      try {
        rmSync(path.join(dir, name), { force: true });
      } catch {
        // ignore
      }
    }
  }

  // 2) 安全副本按时间戳倒序只留最新
  const pattern = new RegExp(`^${escapeRegExp(base)}\\.before-restore-(\\d+)(?:-(?:wal|shm))?$`);
  const stamps = new Set<string>();
  for (const name of readdirSync(dir)) {
    const match = pattern.exec(name);
    if (match !== null && match[1] !== undefined) stamps.add(match[1]);
  }
  if (stamps.size === 0) return { action: 'none' };
  const sorted = [...stamps].sort((a, b) => Number(b) - Number(a));
  const newestStamp = sorted[0] as string;
  for (const older of sorted.slice(1)) {
    removeWithCompanions(path.join(dir, `${base}.before-restore-${older}`));
  }
  const safetyPath = path.join(dir, `${base}.before-restore-${newestStamp}`);

  // 3) 当前库缺失/损坏 → 尝试用安全副本自动还原
  const currentHealthy = existsSync(dbPath) && isQuickCheckOk(dbPath);
  if (!currentHealthy) {
    if (!isUsableBackup(safetyPath)) {
      return {
        action: 'kept',
        detail: `当前数据库不可用，但恢复前安全副本也无法使用，已保留：${path.basename(safetyPath)}`
      };
    }
    let tmp: string | null = `${dbPath}.restore-rollback-${process.pid}-${Date.now()}`;
    try {
      rmSync(tmp, { force: true });
      copyFileSync(safetyPath, tmp);
      fsyncFile(tmp);
      rmSync(`${dbPath}-wal`, { force: true });
      rmSync(`${dbPath}-shm`, { force: true });
      renameWithRetry(tmp, dbPath);
      tmp = null;
      return {
        action: 'restored-safety-copy',
        detail: `当前数据库缺失或损坏，已用恢复前安全副本还原：${path.basename(safetyPath)}`
      };
    } catch (error) {
      if (tmp !== null) {
        try {
          rmSync(tmp, { force: true });
        } catch {
          // ignore
        }
      }
      return {
        action: 'kept',
        detail: `安全副本自动还原失败（${errorMessage(error)}），已保留：${path.basename(safetyPath)}`
      };
    }
  }

  // 4) 当前库健康：有冲突标记 → 保留；无冲突 → 清理
  let hasConflict = true;
  try {
    const raw = openSqlite(dbPath);
    try {
      const row = raw
        .prepare('SELECT value FROM data_meta WHERE key = ?')
        .get(USER_DATA_CONFLICT_KEY) as { value: string } | undefined;
      hasConflict = row !== undefined;
    } finally {
      try {
        raw.close();
      } catch {
        // ignore
      }
    }
  } catch {
    // 读不到状态就保守保留
    hasConflict = true;
  }
  if (hasConflict) {
    return {
      action: 'kept',
      detail: `存在待确认的恢复冲突，保留安全副本：${path.basename(safetyPath)}`
    };
  }
  removeWithCompanions(safetyPath);
  return {
    action: 'cleaned',
    detail: `当前数据库健康且无冲突，已清理旧安全副本：${path.basename(safetyPath)}`
  };
}

/** 冲突解除后清理全部恢复前安全副本（含 -wal/-shm 伴生文件）。 */
export function discardRestoreSafetyCopies(dbPath: string): void {
  const dir = path.dirname(dbPath);
  const base = path.basename(dbPath);
  if (!existsSync(dir)) return;
  const pattern = new RegExp(`^${escapeRegExp(base)}\\.before-restore-(\\d+)(?:-(?:wal|shm))?$`);
  for (const name of readdirSync(dir)) {
    if (pattern.test(name)) {
      try {
        rmSync(path.join(dir, name), { force: true });
      } catch {
        // ignore
      }
    }
  }
}
