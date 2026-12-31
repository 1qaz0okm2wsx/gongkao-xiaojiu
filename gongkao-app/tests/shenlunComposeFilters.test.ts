/**
 * tests/shenlunComposeFilters.test.ts — F-13：申论智能组卷的硬筛选（地区 / 难度 / 近 N 天）。
 *
 * 用临时假源题库（行测空 catalog + 同级「申论」catalog 两套卷）真实跑 composeShenlunSourceQuestions，
 * 不触碰仓库里的真实申论源数据。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

const DAY_MS = 24 * 60 * 60 * 1000;
const MODULE_TYPES = [21, 22, 23, 24, 25] as const;
const MODULE_COUNTS = {
  shenlun_summary: 1,
  shenlun_analysis: 1,
  shenlun_countermeasure: 1,
  shenlun_practical_writing: 1,
  shenlun_essay: 1
};

let tmpDir: string;
let shenlunRoot: string;

function paperJson(paperId: number) {
  const baseId = paperId * 100;
  return {
    paperId,
    info: { name: `假申论卷 ${paperId}` },
    solutions: {
      materials: [],
      solutions: MODULE_TYPES.map((type, index) => ({
        id: baseId + index + 1,
        type,
        content: `<p>第 ${index + 1} 题题干（卷 ${paperId}）</p>`,
        solution: `<p>第 ${index + 1} 题解析</p>`,
        difficulty: 3
      }))
    },
    keypoints: []
  };
}

function writeFakeShenlunPaper(paperId: number, region: string, difficulty: number, year: number) {
  const folder = `p${paperId}`;
  mkdirSync(path.join(shenlunRoot, folder), { recursive: true });
  const jsonFile = `p${paperId}.json`;
  writeFileSync(path.join(shenlunRoot, folder, jsonFile), JSON.stringify(paperJson(paperId)), 'utf8');
  const baseId = paperId * 100;
  const questionIds = MODULE_TYPES.map((_, index) => baseId + index + 1);
  return {
    paperId,
    rawName: `假申论卷 ${paperId}`,
    year,
    group: region,
    region,
    variant: '',
    difficulty,
    source: `假申论-${paperId}`,
    questionCount: questionIds.length,
    chapters: [{ name: '申论', questionCount: questionIds.length }],
    questionIds,
    folder,
    jsonFile
  };
}

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-shenlun-filter-'));
  const xingceRoot = path.join(tmpDir, 'xingce');
  shenlunRoot = path.join(tmpDir, '申论');
  mkdirSync(xingceRoot, { recursive: true });
  mkdirSync(shenlunRoot, { recursive: true });
  writeFileSync(path.join(xingceRoot, 'catalog.json'), JSON.stringify({ papers: [] }), 'utf8');
  const papers = [
    // 卷 1：国考、难度 8（近 1 年）
    writeFakeShenlunPaper(1, '国考', 8, new Date().getFullYear()),
    // 卷 2：省考、难度 2
    writeFakeShenlunPaper(2, '省考', 2, new Date().getFullYear() - 1)
  ];
  writeFileSync(
    path.join(shenlunRoot, 'catalog.json'),
    JSON.stringify({ papers }),
    'utf8'
  );
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'gongkao.db');
  process.env['GONGKAO_SOURCE_LIBRARY_ROOT'] = xingceRoot;
  process.env['GONGKAO_ASSET_CACHE_DIR'] = path.join(tmpDir, 'assets');
});

afterEach(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  delete process.env['GONGKAO_SOURCE_LIBRARY_ROOT'];
  delete process.env['GONGKAO_ASSET_CACHE_DIR'];
  rmSync(tmpDir, { recursive: true, force: true });
});

function baseConfig(overrides: Record<string, unknown> = {}) {
  return {
    mode: 'module_balance',
    moduleCounts: MODULE_COUNTS,
    excludeRecentDays: 0,
    strictCount: true,
    seed: 20261230,
    ...overrides
  };
}

describe('F-13 申论智能组卷地区 / 难度 / 近期作答筛选', () => {
  it('regions 只从指定地区卷抽题', async () => {
    const ctx = getDb();
    const result = await composeShenlunSourceQuestions(ctx, baseConfig({ regions: ['国考'] }));
    expect(result.questionIds).toHaveLength(5);
    const rows = ctx.raw
      .prepare('SELECT external_id AS externalId FROM questions ORDER BY external_id')
      .all() as Array<{ externalId: string }>;
    expect(rows.map((row) => row.externalId)).toEqual([
      'shenlun-101',
      'shenlun-102',
      'shenlun-103',
      'shenlun-104',
      'shenlun-105'
    ]);
    const count = ctx.raw.prepare('SELECT COUNT(*) AS c FROM questions').get() as { c: number };
    expect(count.c).toBe(5);
  });

  it('difficultyMin / difficultyMax 按 catalog difficulty 过滤', async () => {
    const ctx = getDb();
    const easy = await composeShenlunSourceQuestions(
      ctx,
      baseConfig({ difficultyMax: 3, regions: ['省考', '国考'] })
    );
    expect(easy.questionIds).toHaveLength(5);
    const easyIds = ctx.raw
      .prepare('SELECT external_id AS externalId FROM questions')
      .all() as Array<{ externalId: string }>;
    for (const row of easyIds) expect(row.externalId).toMatch(/^shenlun-20[1-5]$/);

    closeDb();
    rmSync(process.env['GONGKAO_DB_PATH'] ?? '', { force: true });

    const ctx2 = getDb();
    const hard = await composeShenlunSourceQuestions(ctx2, baseConfig({ difficultyMin: 5 }));
    expect(hard.questionIds).toHaveLength(5);
    const hardIds = ctx2.raw
      .prepare('SELECT external_id AS externalId FROM questions')
      .all() as Array<{ externalId: string }>;
    for (const row of hardIds) expect(row.externalId).toMatch(/^shenlun-10[1-5]$/);
  });

  it('地区 + 难度组合把题池过滤空时报「申论题池不足」', async () => {
    const ctx = getDb();
    await expect(
      composeShenlunSourceQuestions(ctx, baseConfig({ regions: ['省考'], difficultyMin: 5 }))
    ).rejects.toThrow(/申论题池不足/);
  });

  it('excludeRecentDays 是硬过滤（不放宽），avoidDone 允许第二轮放宽并复用已入选题', async () => {
    const ctx = getDb();
    await importShenlunSourcePaper(ctx, 1);
    const question = ctx.raw
      .prepare("SELECT id FROM questions WHERE external_id = 'shenlun-101'")
      .get() as { id: string } | undefined;
    if (question === undefined) throw new Error('未导入 shenlun-101');
    const now = Date.now();
    ctx.raw
      .prepare(
        `INSERT INTO practice_sessions (id, mode, title, question_ids, started_at, total_questions)
         VALUES ('s-1', 'sequential', '测试', '[]', ?, 0)`
      )
      .run(now);
    ctx.raw
      .prepare(
        `INSERT INTO answer_records (id, session_id, question_id, user_answer, is_correct, answered_at)
         VALUES ('r-1', 's-1', ?, '"答"', 0, ?)`
      )
      .run(question.id, now);

    // 近期作答 → 国考卷唯一一道 summary 题被排除 → 题池不足
    await expect(
      composeShenlunSourceQuestions(
        ctx,
        baseConfig({ regions: ['国考'], excludeRecentDays: 7 })
      )
    ).rejects.toThrow(/申论题池不足/);

    // avoidDone：第一轮避开、第二轮放宽，能抽满 5 题且包含已作答的 shenlun-101
    const avoided = await composeShenlunSourceQuestions(
      ctx,
      baseConfig({ regions: ['国考'], avoidDone: true })
    );
    expect(avoided.questionIds).toHaveLength(5);
    expect(avoided.meta.warnings.some((w) => w.includes('已存在'))).toBe(true);
    const doneRow = ctx.raw
      .prepare("SELECT id FROM questions WHERE external_id = 'shenlun-101'")
      .get() as { id: string };
    expect(avoided.questionIds).toContain(doneRow.id);

    // 把作答时间改到 30 天前 → excludeRecentDays=7 不再排除，可正常抽满
    ctx.raw
      .prepare('UPDATE answer_records SET answered_at = ? WHERE id = ?')
      .run(now - 30 * DAY_MS, 'r-1');
    const old = await composeShenlunSourceQuestions(
      ctx,
      baseConfig({ regions: ['国考'], excludeRecentDays: 7 })
    );
    expect(old.questionIds).toHaveLength(5);
  });
});
