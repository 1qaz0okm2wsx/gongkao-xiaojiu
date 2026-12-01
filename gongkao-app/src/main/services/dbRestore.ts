/**
 * services/dbRestore.ts — 从备份文件安全恢复数据库（纯文件 / 连接操作，不依赖 Electron）。
 *
 * 安全顺序：
 * 1. 在独立连接上校验备份（quick_check + 核心表/列 + 外键 + 可查询），任何失败都不碰当前库；
 * 2. 用 `VACUUM INTO` 把备份（含其 -wal 中尚未检查点的数据）物化为同目录暂存库；
 * 3. 关闭当前连接并把当前库复制为同目录安全副本（.before-restore-<timestamp>）；
 * 4. 清理 -wal / -shm 后用暂存库覆盖当前库；
 * 5. 重新打开并做轻量查询；失败时用安全副本回滚并重新打开；
 * 6. 成功后删除安全副本与暂存库（失败回滚时保留安全副本）。
 */
import { copyFileSync, existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { SCHEMA_VERSION, closeDb, getDb, openSqlite, type DbContext } from '@main/db/client';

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
    if (typeof version === 'number' && version > SCHEMA_VERSION) {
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

/** 回滚：把安全副本写回并用 getDb 重新打开验证；无副本时重新建立可用连接。 */
function rollbackFromSafetyCopy(
  currentPath: string,
  safetyPath: string,
  hasSafetyCopy: boolean,
  walPath: string,
  shmPath: string
): boolean {
  try {
    closeDb();
    rmSync(walPath, { force: true });
    rmSync(shmPath, { force: true });
    if (hasSafetyCopy) {
      copyFileSync(safetyPath, currentPath);
    }
    const reopened = getDb();
    reopened.raw.prepare('SELECT COUNT(*) FROM questions').get();
    if (hasSafetyCopy) {
      try {
        rmSync(safetyPath, { force: true });
      } catch {
        // 副本清理失败不影响回滚成功
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 用备份文件覆盖当前数据库。
 *
 * @param current 当前数据库上下文（只读取 dbPath；真正连接会在替换前关闭）
 * @param backupPath 已存在的备份文件路径
 */
export function restoreDatabaseFromFile(
  current: Pick<DbContext, 'dbPath'>,
  backupPath: string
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
  const safetyPath = `${currentPath}.before-restore-${Date.now()}`;
  const stagingPath = `${currentPath}.restore-staging-${Date.now()}`;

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

  closeDb();

  let safetyCopyCreated = false;
  try {
    if (existsSync(currentPath)) {
      copyFileSync(currentPath, safetyPath);
      safetyCopyCreated = true;
    }
    // 备份的 -wal / -shm 不复制；暂存库已经是 VACUUM 后的单文件快照
    rmSync(walPath, { force: true });
    rmSync(shmPath, { force: true });
    copyFileSync(stagingPath, currentPath);
  } catch (error) {
    const message = errorMessage(error);
    rmSync(stagingPath, { force: true });
    const rolledBack = rollbackFromSafetyCopy(
      currentPath,
      safetyPath,
      safetyCopyCreated,
      walPath,
      shmPath
    );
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

    if (safetyCopyCreated) {
      try {
        rmSync(safetyPath, { force: true });
      } catch {
        // 保留安全副本不影响恢复结果
      }
    }
    return { restored: true, dbPath: reopened.dbPath };
  } catch (error) {
    const message = errorMessage(error);
    closeDb();
    const rolledBack = rollbackFromSafetyCopy(
      currentPath,
      safetyPath,
      safetyCopyCreated,
      walPath,
      shmPath
    );
    throw new Error(
      rolledBack
        ? `恢复失败：${message}；已回滚到恢复前的数据`
        : `恢复失败：${message}；回滚失败，恢复前副本保留在 ${safetyPath}`
    );
  } finally {
    rmSync(stagingPath, { force: true });
  }
}
