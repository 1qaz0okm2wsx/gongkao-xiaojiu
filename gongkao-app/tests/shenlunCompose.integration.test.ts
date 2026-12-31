/**
 * tests/shenlunCompose.integration.test.ts — 申论真实源题库智能组卷。
 *
 * 固定 5 模块各 1 题；只导入最终选中的 5 题；无重复；固定分值结构由 scoring 单测覆盖。
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => process.cwd(),
    getPath: () => '',
    getVersion: () => 'test'
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() }
}));

import { closeDb, getDb } from '@main/db/client';
import {
  composeShenlunSourceQuestions,
  importShenlunSourcePaper
} from '@main/services/sourceLibraryService';

const sourceRoot = path.resolve(process.cwd(), '历年试卷', '题库');
const hasSource = existsSync(path.join(sourceRoot, '申论', 'catalog.json'));
// 真实申论卷可能带大量图片，首次会下载图片缓存（本机实测约 2 分钟）；
// 默认跳过，发布前用 GONGKAO_RUN_SLOW_SOURCE_TESTS=1 跑一次。
const describeIfSource =
  hasSource && process.env['GONGKAO_RUN_SLOW_SOURCE_TESTS'] === '1' ? describe : describe.skip;

let tmpDir = '';

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-shenlun-compose-'));
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'compose.db');
  process.env['GONGKAO_SOURCE_LIBRARY_ROOT'] = sourceRoot;
  process.env['GONGKAO_ASSET_CACHE_DIR'] = path.join(tmpDir, 'assets');
});

afterAll(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  delete process.env['GONGKAO_SOURCE_LIBRARY_ROOT'];
  delete process.env['GONGKAO_ASSET_CACHE_DIR'];
  if (tmpDir !== '') rmSync(tmpDir, { recursive: true, force: true });
});

describeIfSource('申论真实源题库智能组卷', () => {
  it('固定 5 题、5 个模块各 1 题、只写入选中的题', async () => {
    const ctx = getDb();
    const result = await composeShenlunSourceQuestions(ctx, {
      mode: 'module_balance',
      moduleCounts: {
        shenlun_summary: 1,
        shenlun_analysis: 1,
        shenlun_countermeasure: 1,
        shenlun_practical_writing: 1,
        shenlun_essay: 1
      },
      avoidDone: true,
      strictCount: true,
      excludeRecentDays: 0,
      seed: 20261203
    });
    expect(result.questionIds).toHaveLength(5);
    expect(new Set(result.questionIds).size).toBe(5);
    expect(Object.keys(result.meta.moduleDistribution).sort()).toEqual(
      [
        'shenlun_analysis',
        'shenlun_countermeasure',
        'shenlun_essay',
        'shenlun_practical_writing',
        'shenlun_summary'
      ].sort()
    );
    expect(Object.values(result.meta.moduleDistribution)).toEqual([1, 1, 1, 1, 1]);
    // P2-36：难度分布与时长估算来自真实统计（不再硬编码 0 / 25 分钟每题）
    const dist = result.meta.difficultyDistribution;
    expect(Object.keys(dist).sort()).toEqual(['easy', 'hard', 'medium']);
    expect(Object.values(dist).reduce((sum, n) => sum + n, 0)).toBe(5);
    // 5 题 × （150 分钟 ÷ 5 题）= 9000 秒
    expect(result.meta.totalTimeEstimateSeconds).toBe(9000);
    const count = ctx.raw
      .prepare("SELECT COUNT(*) AS c FROM questions WHERE module LIKE 'shenlun_%'")
      .get() as { c: number };
    expect(count.c).toBe(5);
  }, 180_000);

  it('导语母题不单独成题：2010 国考副省级只导入 5 道可作答小题', async () => {
    const ctx = getDb();
    const result = await importShenlunSourcePaper(ctx, 97);
    expect(result.questionCount).toBe(5);
    const rows = ctx.raw
      .prepare(
        `SELECT q.external_id AS externalId
         FROM paper_questions pq
         JOIN questions q ON q.id = pq.question_id
         WHERE pq.paper_id = ?
         ORDER BY pq.section_index, pq.question_number`
      )
      .all('fenbi-shenlun-97') as Array<{ externalId: string }>;
    expect(rows.map((row) => row.externalId)).toEqual([
      'shenlun-9701',
      'shenlun-9702',
      'shenlun-9710',
      'shenlun-9720',
      'shenlun-9730'
    ]);
    expect(rows.some((row) => row.externalId === 'shenlun-9700')).toBe(false);
  }, 180_000);

  it('solution 字段里的 HTML 解析会被保留，不再误标为源数据缺失', async () => {
    const ctx = getDb();
    await importShenlunSourcePaper(ctx, 37);
    const row = ctx.raw
      .prepare("SELECT explanation FROM questions WHERE external_id = 'shenlun-3721'")
      .get() as { explanation: string } | undefined;
    expect(row).toBeDefined();
    expect(row?.explanation).not.toContain('粉笔源数据未提供解析');
    expect(row?.explanation).toContain('第一步');
  }, 180_000);
});