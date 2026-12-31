/**
 * tests/p0QuestionSkip.test.ts — P0-4（核验后降级为静态隐患）：
 * 空题干/空解析不再中止整卷，改为跳过单题 + 警告，同时保证卷面题量/章节/题位一致（真实 SQLite）。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  getBundledPackDirectory: (): string | null => null
}));

import { closeDb, getDb } from '@main/db/client';
import {
  ensurePaperIntegrity,
  getSourceLibraryOverview,
  importSourcePapers,
  setSourceRoot
} from '@main/services/sourceLibraryService';

const PAPER_ID = 900101;
const Q1 = 9100011;
const Q2 = 9100012;
const Q3 = 9100013;
const Q4 = 9100014;

let tmpDir: string;
let sourceRoot: string;
let seq = 0;

function solutionItem(id: number, content: string, explanation: string): Record<string, unknown> {
  return {
    id,
    type: 1,
    content,
    material: null,
    difficulty: 4,
    accessories: [
      { type: 101, options: ['数字技术改变了文化消费的形态', '实体文化消费已经过时', '线上文化消费的质量更高', '应当大力发展数字技术产业'] }
    ],
    correctAnswer: { choice: '0', type: 201 },
    solution: explanation,
    materialIndexes: null,
    solutionAccessories: []
  };
}

function writeSourceRoot(solutions: Array<Record<string, unknown>>): void {
  seq += 1;
  const folder = path.join(sourceRoot, '测试', `${2020 + seq}`);
  mkdirSync(folder, { recursive: true });
  const catalog = {
    generatedAt: '2026-11-28T00:00:00.000Z',
    totalPapers: 1,
    totalQuestions: 4,
    groups: { 省考: 1 },
    papers: [
      {
        paperId: PAPER_ID,
        combineKey: 'test',
        rawName: '2026年测试省公务员录用考试《行测》题（网友回忆版）',
        year: 2026,
        group: '省考',
        region: '测试',
        folderRegion: '测试',
        difficulty: 4,
        source: '2026 测试 省考',
        variant: '',
        questionCount: 4,
        timeSeconds: 3600,
        chapters: [
          { name: '言语理解与表达', questionCount: 2 },
          { name: '常识判断', questionCount: 2 }
        ],
        questionIds: [Q1, Q2, Q3, Q4],
        folder: `测试/${2020 + seq}`,
        pdfFile: '2026 测试 省考-900101.pdf',
        labels: ['测试']
      }
    ],
    structure: ''
  };
  writeFileSync(path.join(sourceRoot, 'catalog.json'), JSON.stringify(catalog, null, 2), 'utf8');
  writeFileSync(
    path.join(folder, '2026 测试 省考-900101.json'),
    JSON.stringify(
      {
        paperId: PAPER_ID,
        info: { name: '2026年测试省公务员录用考试《行测》题（网友回忆版）' },
        solutions: { materials: [], solutions },
        keypoints: [[{ name: '主旨概括' }], [{ name: '主旨概括' }], [{ name: '政治常识' }], [{ name: '政治常识' }]]
      },
      null,
      2
    ),
    'utf8'
  );
}

beforeEach(() => {
  seq = 0;
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-p0-4-'));
  sourceRoot = path.join(tmpDir, '题库');
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'gongkao.db');
  delete process.env['GONGKAO_SOURCE_LIBRARY_ROOT'];
});

afterEach(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('P0-4 空题干/空解析跳过单题并警告', () => {
  it('跳过坏题后卷面题量/章节/题位一致，导入成功并给出警告', async () => {
    writeSourceRoot([
      solutionItem(Q1, '<p>第一题正常题干，关于文化消费的形态变化下列说法正确的是：</p>', '<p>第一题解析：A 项正确。</p>'),
      solutionItem(Q2, '', '<p>第二题解析：该题源题干为空。</p>'),
      solutionItem(Q3, '<p>第三题题干正常但源解析为空，下列关于常识判断的说法正确的是：</p>', ''),
      solutionItem(Q4, '<p>第四题正常题干，关于矛盾双方相互依存的说法正确的是：</p>', '<p>第四题解析：B 项正确。</p>')
    ]);
    const ctx = getDb();
    setSourceRoot(ctx, sourceRoot);

    const result = await importSourcePapers(ctx, [PAPER_ID]);
    expect(result.failedPapers).toBe(0);
    expect(result.failures).toEqual([]);
    expect(result.importedQuestions).toBe(2);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('跳过 2 题');
    expect(result.warnings[0]).toContain(`${Q2}（题干为空）`);
    expect(result.warnings[0]).toContain(`${Q3}（解析为空）`);

    // 只入库两道好题
    const questionRows = ctx.raw
      .prepare('SELECT external_id FROM questions ORDER BY CAST(external_id AS INTEGER)')
      .all() as Array<{ external_id: string }>;
    expect(questionRows.map((row) => row.external_id)).toEqual([String(Q1), String(Q4)]);

    // 卷面题量与章节同步收缩：2 题，两个章节各 1 题
    const paperRow = ctx.raw
      .prepare('SELECT question_count, chapters FROM papers WHERE id = ?')
      .get(`fenbi-xingce-${PAPER_ID}`) as { question_count: number; chapters: string };
    expect(paperRow.question_count).toBe(2);
    expect(JSON.parse(paperRow.chapters) as Array<{ name: string; questionCount: number }>).toEqual([
      { name: '言语理解与表达', questionCount: 1 },
      { name: '常识判断', questionCount: 1 }
    ]);

    // 题位连续且落在正确章节：Q1 → 第 1 节第 1 题；Q4 → 第 2 节第 2 题
    const links = ctx.raw
      .prepare(
        `SELECT q.external_id AS external_id, pq.section_index AS section_index, pq.question_number AS question_number
         FROM paper_questions pq JOIN questions q ON q.id = pq.question_id
         WHERE pq.paper_id = ? ORDER BY pq.question_number`
      )
      .all(`fenbi-xingce-${PAPER_ID}`) as Array<{
      external_id: string;
      section_index: number;
      question_number: number;
    }>;
    expect(links).toEqual([
      { external_id: String(Q1), section_index: 0, question_number: 1 },
      { external_id: String(Q4), section_index: 1, question_number: 2 }
    ]);

    // 概览按有效题量判为已完整导入（不再永远 partial）
    const overview = getSourceLibraryOverview(ctx);
    expect(overview.importedPapers).toBe(1);
    expect(overview.papers[0]?.status).toBe('imported');
    expect(overview.papers[0]?.linkedCount).toBe(2);

    // 完整性检查不把被跳过的坏题当作「缺题」去回源补回
    const integrity = await ensurePaperIntegrity(ctx, `fenbi-xingce-${PAPER_ID}`);
    expect(integrity).toMatchObject({ expected: 2, linked: 2, repaired: 0 });
    expect(integrity.message).toBeNull();
  });

  it('重复导入不重复处理、不重复警告，也不产生重复关联', async () => {
    writeSourceRoot([
      solutionItem(Q1, '<p>第一题正常题干，关于文化消费的形态变化下列说法正确的是：</p>', '<p>第一题解析：A 项正确。</p>'),
      solutionItem(Q2, '', '<p>第二题解析：该题源题干为空。</p>'),
      solutionItem(Q3, '<p>第三题题干正常但源解析为空，下列关于常识判断的说法正确的是：</p>', ''),
      solutionItem(Q4, '<p>第四题正常题干，关于矛盾双方相互依存的说法正确的是：</p>', '<p>第四题解析：B 项正确。</p>')
    ]);
    const ctx = getDb();
    setSourceRoot(ctx, sourceRoot);
    await importSourcePapers(ctx, [PAPER_ID]);

    const second = await importSourcePapers(ctx, [PAPER_ID]);
    expect(second.failedPapers).toBe(0);
    expect(second.importedQuestions).toBe(0);
    expect(second.warnings).toEqual([]);
    expect(second.skippedPapers).toBe(1);
    const counts = ctx.raw
      .prepare(
        `SELECT (SELECT COUNT(*) FROM questions) AS questions,
                (SELECT COUNT(*) FROM paper_questions WHERE paper_id = ?) AS links`
      )
      .get(`fenbi-xingce-${PAPER_ID}`) as { questions: number; links: number };
    expect(counts).toEqual({ questions: 2, links: 2 });
  });

  it('整卷所有题都为空题干时明确失败，不创建 0 题空卷', async () => {
    writeSourceRoot([
      solutionItem(Q1, '', '<p>解析 1</p>'),
      solutionItem(Q2, '', '<p>解析 2</p>'),
      solutionItem(Q3, '', '<p>解析 3</p>'),
      solutionItem(Q4, '', '<p>解析 4</p>')
    ]);
    const ctx = getDb();
    setSourceRoot(ctx, sourceRoot);

    const result = await importSourcePapers(ctx, [PAPER_ID]);
    expect(result.failedPapers).toBe(1);
    expect(result.failures[0]?.reason).toMatch(/全部 4 道题均无法转换/);
    const counts = ctx.raw
      .prepare(
        `SELECT (SELECT COUNT(*) FROM questions) AS questions,
                (SELECT COUNT(*) FROM papers) AS papers`
      )
      .get() as { questions: number; papers: number };
    expect(counts).toEqual({ questions: 0, papers: 0 });
    expect(getSourceLibraryOverview(ctx).papers[0]?.status).toBe('available');
  });
});
