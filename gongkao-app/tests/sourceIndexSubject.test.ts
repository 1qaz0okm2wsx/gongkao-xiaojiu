/**
 * tests/sourceIndexSubject.test.ts — P0-1 / P0-2 回归（真实 SQLite，最小行测+申论夹具）。
 *
 * P0-1：申论 external_id 是 `shenlun-<id>`，源索引也写 `shenlun-<id>`（subject='shenlun'），
 *       不再用裸数字 id 与行测 id 撞车互相覆盖（碰撞样例 23911）。
 * P0-2：申论索引 json_path 相对申论根，回源修复按 subject 取申论根 / 申论 catalog / 申论 DTO；
 *       行测题仍走行测根 / 行测 catalog。
 * v15 迁移：清空旧的无 subject 索引（可能已被申论裸 id 污染）并失效索引标记。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => process.cwd(),
    getPath: () => ''
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() }
}));

vi.mock('@main/services/contentPackService', () => ({
  getBundledPackDirectory: (): string | null => null,
  listBundledPackDirs: (): string[] => []
}));

import { closeDb, getDb, openSqlite, SCHEMA_VERSION } from '@main/db/client';
import {
  auditQuestions,
  importShenlunSourcePaper,
  importSourcePapers,
  refreshSourceIndex,
  setSourceRoot
} from '@main/services/sourceLibraryService';

let tmpDir: string;
let sourceRoot: string;
let xingceRoot: string;
let shenlunRoot: string;

const XPAPER = 900001;
const XQ1 = 23911; // 与申论 23911 撞车的 id（真实数据里就撞）
const XQ2 = 9000012;
const SPAPER = 239;

function xingceBundle(): unknown {
  return {
    paperId: XPAPER,
    info: { name: '2026年测试省公务员录用考试《行测》题（网友回忆版）' },
    solutions: {
      materials: [],
      solutions: [
        {
          id: XQ1,
          type: 1,
          content: '<p>行测 23911 题干：这段文字意在说明什么？</p>',
          material: null,
          difficulty: 3,
          accessories: [
            { type: 101, options: ['选项甲的观点', '选项乙的观点', '选项丙的观点', '选项丁的观点'] }
          ],
          correctAnswer: { choice: '0', type: 201 },
          solution: '<p>行测 23911 解析：故选甲。</p>',
          materialIndexes: null,
          solutionAccessories: []
        },
        {
          id: XQ2,
          type: 2,
          content: '<p>行测 9000012 多选题干：下列正确的有：</p>',
          material: null,
          difficulty: 4,
          accessories: [{ type: 101, options: ['甲说法', '乙说法', '丙说法', '丁说法'] }],
          correctAnswer: { choice: '0,1', type: 201 },
          solution: '<p>行测 9000012 解析：甲乙正确。</p>',
          materialIndexes: null,
          solutionAccessories: []
        }
      ]
    },
    keypoints: [[{ name: '主旨概括' }], [{ name: '矛盾观' }]]
  };
}

function shenlunBundle(): unknown {
  return {
    paperId: SPAPER,
    info: { name: '2008年上海市公考《申论》题' },
    solutions: {
      materials: [],
      // 23910 是导语母题（type=26 且有子题），不是可作答题目，不应入索引/不入库
      q2subQuestionIds: { '23910': [23911, 23912] },
      solutions: [
        {
          id: 23910,
          type: 26,
          content: '<p>请仔细阅读材料，根据要求作答。</p>',
          solutionAccessories: []
        },
        {
          id: 23911,
          type: 21,
          content: '<p>请结合给定资料谈谈进行政府绩效评估的理由。（15分）</p>',
          solution: '<p>解析：政府绩效评估有利于提高行政效率。</p>',
          solutionAccessories: [
            { label: 'reference', content: '<p>参考答案：政府绩效评估能提高行政效率与公信力。</p>' }
          ]
        },
        {
          id: 23912,
          type: 22,
          content: '<p>请归纳给定资料中关于政府绩效评估的主要方式。（15分）</p>',
          solution: '<p>解析：主要方式包括目标管理与公众评议。</p>',
          solutionAccessories: [
            { label: 'reference', content: '<p>参考答案：主要方式有目标管理、公众评议等。</p>' }
          ]
        }
      ]
    }
  };
}

function writeFixtures(): void {
  // 行测根：题库/行测
  mkdirSync(path.join(xingceRoot, '测试', '2026'), { recursive: true });
  writeFileSync(
    path.join(xingceRoot, 'catalog.json'),
    JSON.stringify(
      {
        generatedAt: '2026-12-30T00:00:00.000Z',
        totalPapers: 1,
        totalQuestions: 2,
        groups: { 省考: 1 },
        papers: [
          {
            paperId: XPAPER,
            combineKey: 'test',
            rawName: '2026年测试省公务员录用考试《行测》题（网友回忆版）',
            year: 2026,
            group: '省考',
            region: '测试',
            folderRegion: '测试',
            difficulty: 4,
            source: '2026 测试 省考',
            variant: '',
            questionCount: 2,
            timeSeconds: 3600,
            chapters: [{ name: '言语理解与表达', questionCount: 2 }],
            questionIds: [XQ1, XQ2],
            folder: '测试/2026',
            jsonFile: '2026 测试 省考-900001.json',
            labels: ['测试']
          }
        ],
        structure: ''
      },
      null,
      2
    ),
    'utf8'
  );
  writeFileSync(
    path.join(xingceRoot, '测试', '2026', '2026 测试 省考-900001.json'),
    JSON.stringify(xingceBundle(), null, 2),
    'utf8'
  );

  // 申论根：题库/申论（与行测根同级 —— resolveShenlunRoot 的兄弟目录推导）
  mkdirSync(path.join(shenlunRoot, '上海', '2008'), { recursive: true });
  writeFileSync(
    path.join(shenlunRoot, 'catalog.json'),
    JSON.stringify(
      {
        generatedAt: '2026-12-30T00:00:00.000Z',
        subject: 'shenlun',
        totalPapers: 1,
        totalQuestions: 2,
        groups: { 省考: 1 },
        categories: ['上海'],
        papers: [
          {
            paperId: SPAPER,
            rawName: '2008年上海市公考《申论》题',
            year: 2008,
            group: '省考',
            region: '上海',
            variant: '',
            difficulty: 6,
            source: '2008年上海市公考《申论》题',
            folder: '上海/2008',
            questionCount: 2,
            materialCount: 0,
            chapters: [],
            questionIds: [23911, 23912],
            category: '上海',
            subCategory: '',
            categories: ['上海'],
            subCategories: [],
            recommended: false,
            jsonFile: '2008年上海市公考《申论》题-239.json'
          }
        ]
      },
      null,
      2
    ),
    'utf8'
  );
  writeFileSync(
    path.join(shenlunRoot, '上海', '2008', '2008年上海市公考《申论》题-239.json'),
    JSON.stringify(shenlunBundle(), null, 2),
    'utf8'
  );
}

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-index-subject-'));
  sourceRoot = path.join(tmpDir, '题库');
  xingceRoot = path.join(sourceRoot, '行测');
  shenlunRoot = path.join(sourceRoot, '申论');
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'gongkao.db');
  process.env['GONGKAO_ASSET_CACHE_DIR'] = path.join(tmpDir, 'assets');
  delete process.env['GONGKAO_SOURCE_LIBRARY_ROOT'];
  writeFixtures();
});

afterEach(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  delete process.env['GONGKAO_ASSET_CACHE_DIR'];
  rmSync(tmpDir, { recursive: true, force: true });
});

interface IndexRow {
  externalId: string;
  subject: string;
  paperId: number;
  jsonPath: string;
}

function readIndex(): IndexRow[] {
  return getDb()
    .raw.prepare(
      `SELECT external_id AS externalId, subject, paper_id AS paperId, json_path AS jsonPath
       FROM source_question_index ORDER BY external_id`
    )
    .all() as IndexRow[];
}

describe('P0-1/P0-2 源索引按 subject 区分（行测 / 申论）', () => {
  it('refreshSourceIndex：行测写裸 id、申论写 shenlun- 前缀；json_path 各相对自己的根；跳过导语母题', () => {
    const ctx = getDb();
    setSourceRoot(ctx, sourceRoot); // 题库根 → 自动下钻到 题库/行测
    const res = refreshSourceIndex(ctx);
    expect(res.errors).toEqual([]);
    expect(res.indexed).toBe(4); // 行测 2 + 申论 2（导语母题 23910 不计）

    const rows = readIndex();
    const byId = new Map(rows.map((row) => [row.externalId, row]));

    const x = byId.get('23911');
    expect(x?.subject).toBe('xingce');
    expect(x?.paperId).toBe(XPAPER);
    expect(x?.jsonPath).toBe(path.join('测试', '2026', '2026 测试 省考-900001.json'));

    const s = byId.get('shenlun-23911');
    expect(s?.subject).toBe('shenlun');
    expect(s?.paperId).toBe(SPAPER);
    expect(s?.jsonPath).toBe(path.join('上海', '2008', '2008年上海市公考《申论》题-239.json'));

    expect(byId.get('shenlun-23912')?.subject).toBe('shenlun');
    expect(byId.get('9000012')?.subject).toBe('xingce');
    // 申论不再写裸 id（不覆盖行测 23911），导语母题 23910 不入索引
    expect(byId.has('23912')).toBe(false);
    expect(byId.has('shenlun-23910')).toBe(false);
    expect(rows.filter((row) => row.subject === 'shenlun')).toHaveLength(2);
  });

  it('申论回源修复：按申论根找到源 JSON 并修复 explanation（P0-1 + P0-2）', async () => {
    const ctx = getDb();
    setSourceRoot(ctx, sourceRoot);
    await importShenlunSourcePaper(ctx, SPAPER);

    const q = ctx.raw
      .prepare("SELECT id FROM questions WHERE external_id = 'shenlun-23911'")
      .get() as { id: string } | undefined;
    expect(q).toBeDefined();
    expect(
      (ctx.raw.prepare("SELECT COUNT(*) AS c FROM questions WHERE external_id = 'shenlun-23910'").get() as { c: number }).c
    ).toBe(0);

    ctx.raw
      .prepare("UPDATE questions SET explanation = '' WHERE external_id = 'shenlun-23911'")
      .run();
    const result = await auditQuestions(ctx, { questionId: q!.id, repair: true });
    expect(result.issues).toBeGreaterThan(0);
    expect(result.repaired).toBeGreaterThan(0);
    expect(result.unresolved).toBe(0);

    const after = ctx.raw
      .prepare("SELECT explanation FROM questions WHERE external_id = 'shenlun-23911'")
      .get() as { explanation: string };
    expect(after.explanation).toContain('政府绩效评估有利于提高行政效率');

    const log = ctx.raw
      .prepare('SELECT source_file AS sourceFile, status FROM question_repair_logs WHERE question_id = ?')
      .get(q!.id) as { sourceFile: string | null; status: string } | undefined;
    expect(log?.status).toBe('repaired');
    expect(log?.sourceFile).toContain('2008年上海市公考《申论》题-239.json');
  });

  it('撞车 id 23911：行测题与申论题并存；行测修复仍走行测源 JSON，不被申论覆盖', async () => {
    const ctx = getDb();
    setSourceRoot(ctx, sourceRoot);
    await importSourcePapers(ctx, [XPAPER]);
    await importShenlunSourcePaper(ctx, SPAPER);

    const countByExt = (ext: string): number =>
      (ctx.raw.prepare('SELECT COUNT(*) AS c FROM questions WHERE external_id = ?').get(ext) as { c: number }).c;
    expect(countByExt('23911')).toBe(1); // 行测题
    expect(countByExt('shenlun-23911')).toBe(1); // 申论题 —— 两者同时存在

    // 索引行：行测 23911 的行没有被申论覆盖
    const xRow = ctx.raw
      .prepare("SELECT subject, paper_id AS paperId FROM source_question_index WHERE external_id = '23911'")
      .get() as { subject: string; paperId: number };
    expect(xRow.subject).toBe('xingce');
    expect(xRow.paperId).toBe(XPAPER);

    // 清空行测题题干后回源修复 → 用行测源 JSON 的题干恢复
    const xq = ctx.raw
      .prepare("SELECT id FROM questions WHERE external_id = '23911'")
      .get() as { id: string };
    ctx.raw.prepare("UPDATE questions SET stem = '' WHERE external_id = '23911'").run();
    const result = await auditQuestions(ctx, { questionId: xq.id, repair: true });
    expect(result.repaired).toBeGreaterThan(0);
    expect(result.unresolved).toBe(0);
    const after = ctx.raw
      .prepare("SELECT stem FROM questions WHERE external_id = '23911'")
      .get() as { stem: string };
    expect(after.stem).toContain('行测 23911 题干');
  });
});

describe('v15 迁移：清空旧的无 subject 源索引并失效索引标记', () => {
  it('v14 老库升级到最新 SCHEMA_VERSION：补 subject 列、清空污染索引、删索引 KV', () => {
    closeDb();
    const legacyPath = path.join(tmpDir, 'legacy-v14.db');
    const raw = openSqlite(legacyPath);
    raw.exec(`
      CREATE TABLE source_question_index (
        external_id TEXT PRIMARY KEY,
        paper_id INTEGER NOT NULL,
        paper_source TEXT NOT NULL DEFAULT '',
        json_path TEXT NOT NULL,
        question_index INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE app_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO source_question_index (external_id, paper_id, paper_source, json_path, question_index, updated_at)
      VALUES ('23911', 239, '2008年上海市公考《申论》题', '上海/2008/x.json', 0, 1);
      INSERT INTO app_kv (key, value, updated_at) VALUES ('source.index.builtAt', '1', 1);
      INSERT INTO app_kv (key, value, updated_at) VALUES ('source.index.complete', '1', 1);
      INSERT INTO app_kv (key, value, updated_at) VALUES ('other.key', 'keep', 1);
      PRAGMA user_version = 14;
    `);
    raw.close();

    process.env['GONGKAO_DB_PATH'] = legacyPath;
    const ctx = getDb();
    expect(ctx.raw.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(SCHEMA_VERSION).toBe(16);

    const cols = ctx.raw.pragma('table_info(source_question_index)') as Array<{ name: string }>;
    expect(cols.some((c) => c.name === 'subject')).toBe(true);
    expect(
      (ctx.raw.prepare('SELECT COUNT(*) AS c FROM source_question_index').get() as { c: number }).c
    ).toBe(0);
    const kvKeys = (ctx.raw.prepare('SELECT key FROM app_kv ORDER BY key').all() as Array<{ key: string }>).map(
      (r) => r.key
    );
    expect(kvKeys).toContain('other.key');
    expect(kvKeys).not.toContain('source.index.builtAt');
    expect(kvKeys).not.toContain('source.index.complete');

    // 新写入的行默认 subject='xingce'
    ctx.raw
      .prepare(
        `INSERT INTO source_question_index (external_id, paper_id, paper_source, json_path, question_index, updated_at)
         VALUES ('9000012', 1, 's', 'j', 0, 1)`
      )
      .run();
    const row = ctx.raw
      .prepare("SELECT subject FROM source_question_index WHERE external_id = '9000012'")
      .get() as { subject: string };
    expect(row.subject).toBe('xingce');

    expect(existsSync(legacyPath)).toBe(true);
  });
});
