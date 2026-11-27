/**
 * services/dbRestore.ts — 从备份文件安全恢复数据库（纯文件 / 连接操作，不依赖 Electron）。
 *
 * 安全顺序：
 * 1. 在独立连接上校验备份（quick_check + 核心表 + 可查询），任何失败都不碰当前库；
 * 2. 关闭当前连接并把当前库复制为同目录安全副本（.before-restore-<timestamp>）；
 * 3. 清理 -wal / -shm 后仅用主文件覆盖当前库；
 * 4. 重新打开并做轻量查询；失败时用安全副本回滚并重新打开；
 * 5. 成功后删除安全副本（失败回滚时保留）。
 */
import { copyFileSync, existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { closeDb, getDb, openSqlite, type DbContext } from '@main/db/client';

/** 备份必须具备的核心表（缺任意一张都视为非本应用备份） */
const REQUIRED_TABLES = ['questions', 'practice_sessions', 'answer_records', 'notes'] as const;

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

    // 核心表可实际查询，排除「表名存在但结构损坏」的情况
    raw.prepare('SELECT COUNT(*) FROM questions').get();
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

  closeDb();

  let safetyCopyCreated = false;
  try {
    if (existsSync(currentPath)) {
      copyFileSync(currentPath, safetyPath);
      safetyCopyCreated = true;
    }
    // 备份的 -wal / -shm 不复制；重开时由 SQLite 依据主文件重建
    rmSync(walPath, { force: true });
    rmSync(shmPath, { force: true });
    copyFileSync(backupResolved, currentPath);
  } catch (error) {
    const message = errorMessage(error);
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
  }
}
