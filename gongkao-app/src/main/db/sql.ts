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
 * 「有作答内容」判定 SQL 片段（answer_records 表）：
 * - 客观题提交后 is_correct 非空；
 * - 主观题/真题卷延期判分：有非空答案（user_answer 以 JSON 文本落库）。
 * 仅浏览未作答的记录（只有用时/标记）不算已作答。
 * 用于会话答题卡/已答计数（RAW），不用于错题与全局统计。
 */
export const RAW_ATTEMPTED_SQL =
  "(is_correct IS NOT NULL OR (user_answer IS NOT NULL AND length(trim(user_answer)) > 2))";

/** 已判分口径：真题卷未交卷的原始答案 graded_at 为 NULL，不进入错题/正确率/全局统计。 */
export const GRADED_SQL = '(graded_at IS NOT NULL)';

/**
 * 全局「已作答」口径默认只认已判分记录（保持旧调用点语义）。
 * P2-26：v4/v8 迁移里的 RAW 回填只是历史中间态，v10 总会在其后按 GRADED_SQL 重建物化表。
 */
export const ATTEMPTED_SQL = GRADED_SQL;
