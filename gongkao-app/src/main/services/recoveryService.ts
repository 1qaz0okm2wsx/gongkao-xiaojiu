/**
 * services/recoveryService.ts — 数据库健康检测。
 *
 * 使用独立连接（openSqlite）探测，不触碰当前 DbContext：
 * - 文件不存在视为健康（首次启动，由 getDb 正常初始化）；
 * - PRAGMA quick_check 必须为 ok；
 * - 核心表 questions / practice_sessions / answer_records / notes 必须存在；
 * - questions 表必须可实际查询（排除「表名存在但结构损坏」）。
 * 任何异常都返回 { healthy:false, error:中文 }，且连接一定会关闭。
 */
import { existsSync } from 'node:fs';
import { openSqlite, resolveDatabasePath } from '@main/db/client';

/** 核心表（缺任意一张都视为不可用数据库） */
const REQUIRED_TABLES = ['questions', 'practice_sessions', 'answer_records', 'notes'] as const;

export interface DatabaseHealth {
  healthy: boolean;
  /** 不健康时的中文原因（healthy=true 时为 null） */
  error: string | null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 探测当前数据库（resolveDatabasePath）是否可安全使用 */
export function probeDatabaseHealth(): DatabaseHealth {
  const dbPath = resolveDatabasePath();
  // 首次启动尚无数据库文件：由 getDb 正常创建，视为健康
  if (!existsSync(dbPath)) {
    return { healthy: true, error: null };
  }

  let raw: ReturnType<typeof openSqlite> | null = null;
  try {
    raw = openSqlite(dbPath);

    const check = raw.pragma('quick_check', { simple: true });
    if (typeof check !== 'string' || check.toLowerCase() !== 'ok') {
      return { healthy: false, error: '数据库完整性检查未通过（文件可能已损坏）' };
    }

    const placeholders = REQUIRED_TABLES.map(() => '?').join(', ');
    const rows = raw
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${placeholders})`)
      .all(...REQUIRED_TABLES) as Array<{ name: string }>;
    const found = new Set(rows.map((row) => row.name));
    const missing = REQUIRED_TABLES.filter((table) => !found.has(table));
    if (missing.length > 0) {
      return {
        healthy: false,
        error: `数据库缺少核心表：${missing.join('、')}`
      };
    }

    raw.prepare('SELECT COUNT(*) FROM questions').get();
    return { healthy: true, error: null };
  } catch (error) {
    return {
      healthy: false,
      error: `数据库损坏或无法打开：${errorMessage(error)}`
    };
  } finally {
    if (raw !== null) {
      try {
        raw.close();
      } catch {
        // 关闭失败不影响健康结论
      }
    }
  }
}
