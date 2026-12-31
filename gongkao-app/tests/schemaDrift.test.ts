/**
 * tests/schemaDrift.test.ts — 运行期 DDL 与 drizzle schema.ts 的漂移检查。
 *
 * 背景：运行时只执行 `BOOTSTRAP_DDL + migrateSchema`，从不读 src/main/db/migrations/。
 * 曾出现 schema.ts 有索引、DDL 没有；DDL 有表（data_meta / wrong_book_overrides）、
 * schema.ts 没导出。这里在真实 SQLite 上把两边对齐，防止再次静默漂移。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getTableName } from 'drizzle-orm';

vi.mock('electron', () => ({}));

import { closeDb, getDb } from '@main/db/client';
import {
  aiAnalyses,
  answerRecords,
  appKv,
  dataMeta,
  essayDrafts,
  importBatches,
  moduleDailyStats,
  notes,
  paperQuestions,
  papers,
  practiceSessions,
  questionLatestFlags,
  questionLatestOutcome,
  questionRepairLogs,
  questionTags,
  questions,
  sourceQuestionIndex,
  specialDrills,
  statsSnapshots,
  studyGoals,
  tags,
  wrongBookOverrides
} from '@main/db/schema';

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-schema-drift-'));
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'test.db');
});

afterAll(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('运行期 DDL 与 schema.ts 一致', () => {
  it('所有 DDL 表都有 drizzle schema 定义，且没有多余/缺失', () => {
    const ctx = getDb();
    const runtime = (
      ctx.raw
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'notes_fts%' ORDER BY name"
        )
        .all() as Array<{ name: string }>
    ).map((row) => row.name);

    const schemaTables = [
      questions,
      papers,
      paperQuestions,
      tags,
      questionTags,
      practiceSessions,
      answerRecords,
      notes,
      essayDrafts,
      aiAnalyses,
      specialDrills,
      appKv,
      dataMeta,
      studyGoals,
      importBatches,
      sourceQuestionIndex,
      questionRepairLogs,
      statsSnapshots,
      questionLatestFlags,
      questionLatestOutcome,
      wrongBookOverrides,
      moduleDailyStats
    ].map((table) => getTableName(table));

    expect(runtime).toEqual([...schemaTables].sort());
  });

  it('schema.ts 声明的关键索引在真实库里都存在', () => {
    const ctx = getDb();
    const indexes = new Set(
      (
        ctx.raw
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'")
          .all() as Array<{ name: string }>
      ).map((row) => row.name)
    );
    for (const name of [
      'questions_external_id_uq',
      'questions_region_idx',
      'questions_has_images_idx',
      'wrong_book_overrides_state_idx'
    ]) {
      expect(indexes.has(name), `缺少索引 ${name}`).toBe(true);
    }
  });
});
