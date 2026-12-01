/**
 * db/sql.ts — better-sqlite3 原生查询的类型安全薄封装。
 *
 * 泛型顺序：prepare<绑定参数元组, 行类型>。本文件不 import electron，
 * 便于纯函数层（analytics 等）安全复用。
 */
import type Database from 'better-sqlite3';

export type SqlParam = string | number | null;

/** 查询多行（行类型由调用方显式给出） */
export function queryAll<Row>(
  raw: Database.Database,
  sqlText: string,
  params: ReadonlyArray<SqlParam> = []
): Row[] {
  const stmt = raw.prepare<SqlParam[], Row>(sqlText);
  return stmt.all(...params);
}

/** 查询单行（可能不存在 -> undefined） */
export function queryOne<Row>(
  raw: Database.Database,
  sqlText: string,
  params: ReadonlyArray<SqlParam> = []
): Row | undefined {
  const stmt = raw.prepare<SqlParam[], Row>(sqlText);
  return stmt.get(...params);
}

/** 执行写语句（不取结果） */
export function runSql(
  raw: Database.Database,
  sqlText: string,
  params: ReadonlyArray<SqlParam> = []
): void {
  raw.prepare<SqlParam[]>(sqlText).run(...params);
}

/**
 * 「已作答」判定 SQL 片段（answer_records 表）：
 * - 自动判分题：is_correct 非空（有判分结果）；
 * - 主观题（subjective / essay，is_correct 恒为 null）：有非空答案
 *   （user_answer 以 JSON 文本落库：空串 '""'、空数组 '[]' 长度均 ≤ 2，1–2 字短答案
 *   经 JSON.stringify 后也 > 2；saveAnswer 已按 trim 后非空过滤空白答案）。
 * 仅浏览未作答的记录（只有用时/标记）不算已作答，不进任何统计。
 */
export const ATTEMPTED_SQL =
  "(is_correct IS NOT NULL OR (user_answer IS NOT NULL AND length(trim(user_answer)) > 2))";
