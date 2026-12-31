/**
 * tests/sourceLibrary.test.ts — 地区源题库导入 / 回源修复 / 试卷完整性（真实 SQLite）。
 *
 * 源 JSON 使用真实粉笔题面（从正式题库复制的最小样例），不编造题干/答案/解析。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

import { closeDb, getDb, type DbContext } from '@main/db/client';
import {
  auditQuestions,
  composeSourceQuestions,
  ensurePaperIntegrity,
  getSourceLibraryOverview,
  getSourceLibraryStats,
  importSourcePapers,
  refreshSourceIndex,
  refreshSourceIndexAsync,
  requestSourceImportCancel,
  setSourceRoot,
  sniffImageMime
} from '@main/services/sourceLibraryService';
import { deleteQuestions, saveQuestion } from '@main/services/questionService';

let tmpDir: string;
let sourceRoot: string;

const PAPER_ID = 900001;
const Q1 = 9000011;
const Q2 = 9000012;

function sourceBundle(): unknown {
  return {
    paperId: PAPER_ID,
    info: { name: '2026年测试省公务员录用考试《行测》题（网友回忆版）' },
    solutions: {
      materials: [],
      solutions: [
        {
          id: Q1,
          type: 1,
          content:
            '<p>传统的文化消费偏重实体，逛书店、看展览、听戏剧……而随着数字技术的发展，文化消费的形态正在发生深刻变化：线上音乐会、云展览、数字阅读……足不出户即可享受文化大餐。这段文字意在说明：</p>',
          material: null,
          difficulty: 4,
          accessories: [
            { type: 101, options: ['数字技术改变了文化消费的形态', '实体文化消费已经过时', '线上文化消费的质量更高', '应当大力发展数字技术产业'] }
          ],
          correctAnswer: { choice: '0', type: 201 },
          solution: '<p>文段先陈述传统实体文化消费，再用“而”转折引出重点：数字技术使文化消费形态发生深刻变化。故正确答案为A。</p>',
          materialIndexes: null,
          solutionAccessories: []
        },
        {
          id: Q2,
          type: 2,
          content: '<p>下列各项体现出矛盾双方相互依存或相互转化的辩证思想的有：</p>',
          material: null,
          difficulty: 5,
          accessories: [
            { type: 101, options: ['有无相生，难易相成，长短相形', '祸兮福所倚，福兮祸所伏', '物必先腐，而后虫生', '贵上极则反贱，贱下极则反贵'] }
          ],
          correctAnswer: { choice: '0,1,3', type: 201 },
          solution: '<p>A、B、D三项均体现矛盾双方相互依存或相互转化。故正确答案为ABD。</p>',
          materialIndexes: null,
          solutionAccessories: []
        }
      ]
    },
    keypoints: [[{ name: '主旨概括' }], [{ name: '矛盾观' }]]
  };
}

function writeSourceRoot(): void {
  const folder = path.join(sourceRoot, '测试', '2026');
  mkdirSync(folder, { recursive: true });
  const catalog = {
    generatedAt: '2026-11-28T00:00:00.000Z',
    totalPapers: 1,
    totalQuestions: 2,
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
        questionCount: 2,
        timeSeconds: 3600,
        chapters: [{ name: '言语理解与表达', questionCount: 2 }],
        questionIds: [Q1, Q2],
        folder: '测试/2026',
        pdfFile: '2026 测试 省考-900001.pdf',
        labels: ['测试']
      }
    ],
    structure: ''
  };
  writeFileSync(path.join(sourceRoot, 'catalog.json'), JSON.stringify(catalog, null, 2), 'utf8');
  writeFileSync(
    path.join(folder, '2026 测试 省考-900001.json'),
    JSON.stringify(sourceBundle(), null, 2),
    'utf8'
  );
}

function linkedCount(ctx: DbContext): number {
  const row = ctx.raw
    .prepare('SELECT COUNT(*) AS c FROM paper_questions WHERE paper_id = ?')
    .get(`fenbi-xingce-${PAPER_ID}`) as { c: number };
  return row.c;
}

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-source-'));
  sourceRoot = path.join(tmpDir, '题库');
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'gongkao.db');
  delete process.env['GONGKAO_SOURCE_LIBRARY_ROOT'];
  writeSourceRoot();
});

afterEach(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('地区源题库', () => {
  it('总览：源卷可见但未入库，不计入已入库', () => {
    const ctx = getDb();
    setSourceRoot(ctx, sourceRoot);
    const overview = getSourceLibraryOverview(ctx);
    expect(overview.available).toBe(true);
    expect(overview.totalPapers).toBe(1);
    expect(overview.importedPapers).toBe(0);
    expect(overview.optionalPapers).toBe(1);
    expect(overview.totalQuestionSlots).toBe(2);
    expect(overview.papers[0]?.status).toBe('available');
    expect(overview.papers[0]?.jsonAvailable).toBe(true);
    // 旧 catalog 只有 pdfFile 且 PDF 不在磁盘：必须如实显示不可用，不能假装能打开。
    expect(overview.papers[0]?.pdfAvailable).toBe(false);
  });

  it('catalog 用 jsonFile 描述源 JSON、没有 pdfFile：JSON 可读且 PDF 明确不可用', async () => {
    const ctx = getDb();
    const catalogFile = path.join(sourceRoot, 'catalog.json');
    const catalog = JSON.parse(readFileSync(catalogFile, 'utf8')) as {
      papers: Array<Record<string, unknown>>;
    };
    const paper = catalog.papers[0];
    if (paper === undefined) throw new Error('测试 catalog 缺少 paper');
    paper['jsonFile'] = '2026 测试 省考-900001.json';
    delete paper['pdfFile'];
    writeFileSync(catalogFile, JSON.stringify(catalog, null, 2), 'utf8');

    setSourceRoot(ctx, sourceRoot);
    const overview = getSourceLibraryOverview(ctx);
    const row = overview.papers[0];
    expect(row?.jsonAvailable).toBe(true);
    expect(row?.pdfAvailable).toBe(false);
    expect(row?.pdfFile).toBe('');

    const result = await importSourcePapers(ctx, [PAPER_ID]);
    expect(result.failedPapers).toBe(0);
    const stored = ctx.raw
      .prepare('SELECT pdf_file FROM papers WHERE id = ?')
      .get(`fenbi-xingce-${PAPER_ID}`) as { pdf_file: string | null };
    // 没有原卷 PDF 时数据库不能保存一个指向不存在文件的路径。
    expect(stored.pdf_file).toBeNull();
  });

  it('概览缓存与轻量统计：列表不传章节明细，重复调用复用缓存', () => {
    const ctx = getDb();
    setSourceRoot(ctx, sourceRoot);
    const first = getSourceLibraryOverview(ctx);
    const second = getSourceLibraryOverview(ctx);
    expect(second).toBe(first);
    expect(first.papers[0]?.chapters).toEqual([]);
    const stats = getSourceLibraryStats(ctx);
    expect(stats).toEqual({
      available: true,
      totalPapers: 1,
      importedPapers: 0,
      optionalPapers: 1,
      totalQuestionSlots: 2,
      uniqueQuestions: 2
    });
  });

  it('导入源卷：真实题干/答案/解析入库，建立卷面顺序与地区', async () => {
    const ctx = getDb();
    setSourceRoot(ctx, sourceRoot);
    const result = await importSourcePapers(ctx, [PAPER_ID]);
    expect(result.failedPapers).toBe(0);
    expect(result.failures).toEqual([]);
    expect(result.importedQuestions).toBe(2);

    const rows = ctx.raw
      .prepare('SELECT external_id, region, source, correct_answer FROM questions ORDER BY external_id')
      .all() as Array<{ external_id: string; region: string; source: string; correct_answer: string }>;
    expect(rows).toHaveLength(2);
    expect(rows[0]?.external_id).toBe(String(Q1));
    expect(rows[0]?.region).toBe('测试');
    expect(rows[0]?.source).toBe('2026 测试 省考');
    expect(JSON.parse(rows[0]?.correct_answer ?? 'null')).toBe('A');

    const paper = ctx.raw
      .prepare('SELECT id, question_count, region FROM papers WHERE id = ?')
      .get(`fenbi-xingce-${PAPER_ID}`) as { id: string; question_count: number; region: string };
    expect(paper.question_count).toBe(2);
    expect(paper.region).toBe('测试');
    expect(linkedCount(ctx)).toBe(2);

    const order = ctx.raw
      .prepare('SELECT question_number FROM paper_questions WHERE paper_id = ? ORDER BY question_number')
      .all(`fenbi-xingce-${PAPER_ID}`) as Array<{ question_number: number }>;
    expect(order.map((r) => r.question_number)).toEqual([1, 2]);

    const overview = getSourceLibraryOverview(ctx);
    expect(overview.importedPapers).toBe(1);
    expect(overview.papers[0]?.status).toBe('imported');
    // 源目录是只读真源：运行期导入不得在题库目录下创建 .build / 图片缓存。
    expect(existsSync(path.join(sourceRoot, '.build'))).toBe(false);
  });

  it('删除保护：属于真题卷的题不允许直接删除，避免整卷缺题', async () => {
    const ctx = getDb();
    setSourceRoot(ctx, sourceRoot);
    await importSourcePapers(ctx, [PAPER_ID]);
    const row = ctx.raw
      .prepare('SELECT id FROM questions WHERE external_id = ?')
      .get(String(Q1)) as { id: string };
    expect(() => deleteQuestions(ctx, [row.id])).toThrow(/真题卷/);
    const count = ctx.raw
      .prepare('SELECT COUNT(*) AS c FROM questions')
      .get() as { c: number };
    expect(count.c).toBe(2);
    expect(linkedCount(ctx)).toBe(2);
  });

  it('回源修复：题干被清空后按题目唯一 id 从源 JSON 恢复，并留下可追溯日志', async () => {
    const ctx = getDb();
    setSourceRoot(ctx, sourceRoot);
    await importSourcePapers(ctx, [PAPER_ID]);
    const row = ctx.raw
      .prepare('SELECT id FROM questions WHERE external_id = ?')
      .get(String(Q1)) as { id: string };
    ctx.raw.prepare('UPDATE questions SET stem = ? WHERE id = ?').run('', row.id);

    const audit = await auditQuestions(ctx, { questionId: row.id, repair: true });
    expect(audit.issues).toBeGreaterThan(0);
    expect(audit.repaired).toBeGreaterThan(0);
    expect(audit.unresolved).toBe(0);

    const repaired = ctx.raw
      .prepare('SELECT stem FROM questions WHERE id = ?')
      .get(row.id) as { stem: string };
    expect(repaired.stem).toContain('传统的文化消费');

    const logs = ctx.raw
      .prepare('SELECT field, status, source_file FROM question_repair_logs WHERE question_id = ?')
      .all(row.id) as Array<{ field: string; status: string; source_file: string }>;
    expect(logs.some((log) => log.field === 'stem' && log.status === 'repaired')).toBe(true);
    expect(logs[0]?.source_file).toContain('2026 测试 省考-900001.json');
  });

  it('试卷完整性：关联被删后从源卷补回并重建卷面题号', async () => {
    const ctx = getDb();
    setSourceRoot(ctx, sourceRoot);
    await importSourcePapers(ctx, [PAPER_ID]);
    const q2 = ctx.raw
      .prepare('SELECT id FROM questions WHERE external_id = ?')
      .get(String(Q2)) as { id: string };
    ctx.raw
      .prepare('DELETE FROM paper_questions WHERE paper_id = ? AND question_id = ?')
      .run(`fenbi-xingce-${PAPER_ID}`, q2.id);
    expect(linkedCount(ctx)).toBe(1);

    const integrity = await ensurePaperIntegrity(ctx, `fenbi-xingce-${PAPER_ID}`);
    expect(integrity.repaired).toBe(1);
    expect(integrity.linked).toBe(2);
    expect(linkedCount(ctx)).toBe(2);
  });

  it('试卷字段校验：题位齐全但题干被清空时也会按唯一 id 回源修复', async () => {
    const ctx = getDb();
    setSourceRoot(ctx, sourceRoot);
    await importSourcePapers(ctx, [PAPER_ID]);
    const q1 = ctx.raw
      .prepare('SELECT id FROM questions WHERE external_id = ?')
      .get(String(Q1)) as { id: string };
    ctx.raw.prepare('UPDATE questions SET stem = ? WHERE id = ?').run('', q1.id);

    const integrity = await ensurePaperIntegrity(ctx, `fenbi-xingce-${PAPER_ID}`);
    expect(integrity.repaired).toBeGreaterThan(0);
    expect(integrity.message).toContain('修复');
    const repaired = ctx.raw.prepare('SELECT stem FROM questions WHERE id = ?').get(q1.id) as {
      stem: string;
    };
    expect(repaired.stem).toContain('传统的文化消费');
    const logs = ctx.raw
      .prepare('SELECT field, status FROM question_repair_logs WHERE question_id = ?')
      .all(q1.id) as Array<{ field: string; status: string }>;
    expect(logs.some((log) => log.field === 'stem' && log.status === 'repaired')).toBe(true);
  });

  it('真实源卷：2023 山东选调（50 题、无图片）可完整导入并保留题号', async () => {
    const realRoot = path.join(process.cwd(), '历年试卷', '题库');
    if (!existsSync(path.join(realRoot, 'catalog.json'))) return;
    const realPaperId = 5737916;
    const ctx = getDb();
    setSourceRoot(ctx, realRoot);
    const catalog = JSON.parse(readFileSync(path.join(realRoot, 'catalog.json'), 'utf8')) as {
      papers: Array<{ paperId: number; source: string; questionCount: number }>;
    };
    const entry = catalog.papers.find((p) => p.paperId === realPaperId);
    if (entry === undefined) return;

    const result = await importSourcePapers(ctx, [realPaperId]);
    expect(result.failures).toEqual([]);
    expect(result.importedQuestions).toBe(entry.questionCount);

    const count = ctx.raw
      .prepare('SELECT COUNT(*) AS c FROM questions WHERE source = ?')
      .get(entry.source) as { c: number };
    expect(count.c).toBe(entry.questionCount);
    expect(linkedCountFor(ctx, realPaperId)).toBe(entry.questionCount);
  });

  it('编辑源题库题目不会把带 key 指纹改成普通指纹（否则内容包重导入会失败）', async () => {
    const ctx = getDb();
    setSourceRoot(ctx, sourceRoot);
    await importSourcePapers(ctx, [PAPER_ID]);
    const row = ctx.raw
      .prepare(
        `SELECT id, external_id, fingerprint, stem, options, correct_answer, explanation,
                module, sub_module, difficulty, source, year, cognitive_level, material, group_id
         FROM questions WHERE external_id = ?`
      )
      .get(String(Q1)) as {
      id: string;
      external_id: string;
      fingerprint: string;
      stem: string;
      options: string | null;
      correct_answer: string;
      explanation: string;
      module: string;
      sub_module: string;
      difficulty: number;
      source: string;
      year: number | null;
      cognitive_level: string | null;
      material: string | null;
      group_id: string | null;
    };
    expect(row.external_id).toBe(String(Q1));

    const saved = saveQuestion(ctx, {
      id: row.id,
      type: 'single_choice',
      stem: row.stem,
      options: row.options !== null ? (JSON.parse(row.options) as Record<string, string>) : null,
      correctAnswer: (() => {
        const parsed: unknown = JSON.parse(row.correct_answer);
        return Array.isArray(parsed) ? (parsed as string[]) : [String(parsed)];
      })(),
      explanation: `${row.explanation}（仅编辑解析）`,
      module: row.module as 'verbal',
      subModule: row.sub_module,
      difficulty: row.difficulty,
      source: row.source,
      year: row.year,
      cognitiveLevel: null,
      material: row.material,
      groupId: row.group_id,
      tags: []
    });
    expect(saved).not.toBe('duplicate');
    const after = ctx.raw
      .prepare('SELECT fingerprint, external_id FROM questions WHERE id = ?')
      .get(row.id) as { fingerprint: string; external_id: string };
    expect(after.fingerprint).toBe(row.fingerprint);
    expect(after.external_id).toBe(String(Q1));
  });

  it('判断题题型：源 type=5（choice 0/1）与 type=12（文字答案）都落为 true_false', async () => {
    const ctx = getDb();
    const judgmentPaperId = 900002;
    const folder = path.join(sourceRoot, '测试', '2026');
    const catalog = JSON.parse(readFileSync(path.join(sourceRoot, 'catalog.json'), 'utf8')) as {
      papers: unknown[];
    };
    const bundle = {
      paperId: judgmentPaperId,
      info: { name: '判断题测试卷' },
      solutions: {
        materials: [],
        solutions: [
          {
            id: 9000021,
            type: 5,
            content: '<p>依法行政是依法治国的关键。（ ）</p>',
            accessories: [],
            correctAnswer: { choice: '0', type: 201 },
            solution: '<p>依法行政是依法治国的关键，故该说法正确。</p>',
            materialIndexes: null
          },
          {
            id: 9000022,
            type: 12,
            content: '<p>行政处罚只能由行政机关实施。（ ）</p>',
            accessories: [],
            correctAnswer: { answer: '<p>错误</p>', type: 203 },
            solution: '<p>行政处罚也可由法律法规授权的组织实施，故该说法错误。</p>',
            materialIndexes: null
          }
        ]
      },
      keypoints: [[{ name: '行政法' }], [{ name: '行政法' }]]
    };
    catalog.papers.push({
      paperId: judgmentPaperId,
      combineKey: 'judgment',
      rawName: '判断题测试卷',
      year: 2026,
      group: '省考',
      region: '测试',
      folderRegion: '测试',
      difficulty: 2,
      source: '2026 测试 判断',
      variant: '',
      questionCount: 2,
      timeSeconds: 600,
      chapters: [{ name: '常识判断', questionCount: 2 }],
      questionIds: [9000021, 9000022],
      folder: '测试/2026',
      pdfFile: '2026 测试 判断-900002.pdf',
      labels: ['测试']
    });
    writeFileSync(path.join(sourceRoot, 'catalog.json'), JSON.stringify(catalog, null, 2), 'utf8');
    writeFileSync(
      path.join(folder, '2026 测试 判断-900002.json'),
      JSON.stringify(bundle, null, 2),
      'utf8'
    );
    setSourceRoot(ctx, sourceRoot);
    const result = await importSourcePapers(ctx, [judgmentPaperId]);
    expect(result.failures).toEqual([]);

    const rows = ctx.raw
      .prepare('SELECT type, correct_answer FROM questions WHERE source = ? ORDER BY external_id')
      .all('2026 测试 判断') as Array<{ type: string; correct_answer: string }>;
    expect(rows.map((r) => r.type)).toEqual(['true_false', 'true_false']);
    expect(rows.map((r) => JSON.parse(r.correct_answer) as string)).toEqual(['true', 'false']);
  });
  it('catalog.json 损坏时总览安全降级为不可用，不抛裸 SyntaxError', () => {
    const ctx = getDb();
    setSourceRoot(ctx, sourceRoot);
    writeFileSync(path.join(sourceRoot, 'catalog.json'), '{not json', 'utf8');
    expect(() => getSourceLibraryOverview(ctx)).not.toThrow();
    const overview = getSourceLibraryOverview(ctx);
    expect(overview.available).toBe(false);
    expect(overview.papers).toEqual([]);
  });

  it('P2-39 单卷导入不写索引建立时间；refreshSourceIndex 完整建索引后才显示 indexBuiltAt', async () => {
    const ctx = getDb();
    setSourceRoot(ctx, sourceRoot);
    const result = await importSourcePapers(ctx, [PAPER_ID]);
    expect(result.failedPapers).toBe(0);
    // 单卷增量索引只写入部分卷：complete 未置位，builtAt 必须为 null
    const kvComplete = ctx.raw
      .prepare('SELECT value FROM app_kv WHERE key = ?')
      .get('source.index.complete') as { value: string } | undefined;
    expect(kvComplete?.value).not.toBe('1');
    expect(getSourceLibraryOverview(ctx).indexBuiltAt).toBeNull();

    const refreshed = refreshSourceIndex(ctx);
    expect(refreshed.errors).toEqual([]);
    expect(refreshed.indexed).toBe(2);
    const overview = getSourceLibraryOverview(ctx);
    expect(typeof overview.indexBuiltAt).toBe('number');
    expect(overview.indexBuiltAt ?? 0).toBeGreaterThan(0);
    expect(overview.indexedQuestions).toBe(2);

    // P2-12：异步刷新（分片让出事件循环）与同步版结果一致
    const asyncRefreshed = await refreshSourceIndexAsync(ctx);
    expect(asyncRefreshed).toEqual(refreshed);
    expect(getSourceLibraryOverview(ctx).indexedQuestions).toBe(2);
  });

  it('P2-10 读取 .build/shenlun-assets 旧图片缓存，带图题无需联网即可导入', async () => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lzC1WQAAAABJRU5ErkJggg==',
      'base64'
    );
    const imgUrl = 'https://img.example.test/formula.png';
    const assetDir = path.join(sourceRoot, '.build', 'shenlun-assets');
    mkdirSync(assetDir, { recursive: true });
    writeFileSync(path.join(assetDir, 'cached.png'), png);
    writeFileSync(
      path.join(assetDir, 'index.json'),
      JSON.stringify([
        { url: imgUrl, file: 'cached.png', type: 'image/png', size: png.length, sha256: 'cached' }
      ]),
      'utf8'
    );
    const jsonFile = path.join(sourceRoot, '测试', '2026', '2026 测试 省考-900001.json');
    const bundle = JSON.parse(readFileSync(jsonFile, 'utf8')) as {
      solutions: { solutions: Array<{ content: string }> };
    };
    const first = bundle.solutions.solutions[0];
    if (first === undefined) throw new Error('fixture 缺少题目');
    first.content = `<p>看图<img src="${imgUrl}">并作答</p>`;
    writeFileSync(jsonFile, JSON.stringify(bundle), 'utf8');

    const ctx = getDb();
    setSourceRoot(ctx, sourceRoot);
    const result = await importSourcePapers(ctx, [PAPER_ID]);
    expect(result.failedPapers).toBe(0);
    const row = ctx.raw
      .prepare('SELECT stem FROM questions WHERE external_id = ?')
      .get(String(Q1)) as { stem: string } | undefined;
    expect(row?.stem ?? '').toContain('data:image/png;base64,');
  });

  it('P2-10b 旧缓存把 BMP 错标为 image/jpeg 时，导入仍按 image/bmp 内嵌（真实源站 Content-Type 误标）', async () => {
    const bmp = Buffer.alloc(54);
    bmp.write('BM', 0, 'ascii');
    bmp.writeUInt32LE(54, 2);
    bmp.writeUInt32LE(40, 14); // BITMAPINFOHEADER
    const imgUrl = 'https://img.example.test/diagram.bmp?width=700';
    const assetDir = path.join(sourceRoot, '.build', 'assets');
    mkdirSync(assetDir, { recursive: true });
    writeFileSync(path.join(assetDir, 'cached.bmp'), bmp);
    writeFileSync(
      path.join(assetDir, 'index.json'),
      JSON.stringify([
        {
          url: imgUrl,
          file: 'cached.bmp',
          type: 'image/jpeg', // 旧版 sniff 被响应头 image/jpeg 误导后落盘的错误类型
          size: bmp.length,
          sha256: 'cached-bmp'
        }
      ]),
      'utf8'
    );
    const jsonFile = path.join(sourceRoot, '测试', '2026', '2026 测试 省考-900001.json');
    const bundle = JSON.parse(readFileSync(jsonFile, 'utf8')) as {
      solutions: { solutions: Array<{ content: string }> };
    };
    const first = bundle.solutions.solutions[0];
    if (first === undefined) throw new Error('fixture 缺少题目');
    first.content = `<p>看图<img src="${imgUrl}">并作答</p>`;
    writeFileSync(jsonFile, JSON.stringify(bundle), 'utf8');

    const ctx = getDb();
    setSourceRoot(ctx, sourceRoot);
    const result = await importSourcePapers(ctx, [PAPER_ID]);
    expect(result.failedPapers).toBe(0);
    const row = ctx.raw
      .prepare('SELECT stem FROM questions WHERE external_id = ?')
      .get(String(Q1)) as { stem: string } | undefined;
    expect(row?.stem ?? '').toContain('data:image/bmp;base64,');
    expect(row?.stem ?? '').not.toContain('data:image/jpeg;base64,');
  });

  it('sniffImageMime 优先按字节魔数识别（含 BMP），contentType 仅兜底', () => {
    const bmp = Buffer.alloc(54);
    bmp.write('BM', 0, 'ascii');
    bmp.writeUInt32LE(40, 14);
    expect(sniffImageMime(bmp, 'image/jpeg', 'https://x.test/a.bmp')).toBe('image/bmp');
    expect(
      sniffImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'image/jpeg', 'u')
    ).toBe('image/png');
    expect(sniffImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), 'image/png', 'u')).toBe('image/jpeg');
    expect(sniffImageMime(Buffer.from('RIFF0000WEBP', 'ascii'), 'image/png', 'u')).toBe('image/webp');
    expect(sniffImageMime(Buffer.from('GIF89a', 'ascii'), 'image/png', 'u')).toBe('image/gif');
    // 未知字节且 content-type 未声明位图：抛错（不把坏数据当图片内嵌）
    expect(() => sniffImageMime(Buffer.from('hello', 'ascii'), 'text/plain', 'u')).toThrow(
      /无法识别图片类型/
    );
  });

  it('P2-64 配置 subModuleCounts 时按真实宽口径子模块生成分布', async () => {
    const ctx = getDb();
    setSourceRoot(ctx, sourceRoot);
    // fixture 只有言语题，Q1 keypoint=主旨概括、Q2 keypoint=矛盾观，宽口径都归「片段阅读」
    const result = await composeSourceQuestions(
      ctx,
      {
        mode: 'module_balance',
        moduleCounts: { verbal: 1 },
        subModuleCounts: { verbal: { 片段阅读: 1 } },
        excludeRecentDays: 0,
        seed: 7
      },
      false
    );
    expect(result.questionIds).toHaveLength(1);
    expect(result.meta.subModuleDistribution).toEqual({ 片段阅读: 1 });
  });

  it('P2-19 源卷导入可取消：start 阶段请求取消后不再导入任何套卷', async () => {
    const ctx = getDb();
    setSourceRoot(ctx, sourceRoot);
    const stages: string[] = [];
    const result = await importSourcePapers(ctx, [PAPER_ID], (progress) => {
      stages.push(progress.stage);
      if (progress.stage === 'start') requestSourceImportCancel();
    });
    expect(result.cancelled).toBe(true);
    expect(result.importedPapers).toBe(0);
    expect(result.importedQuestions).toBe(0);
    expect(linkedCount(ctx)).toBe(0);
    expect(stages).toContain('cancelled');
    expect(stages).not.toContain('done');
  });

});

function linkedCountFor(ctx: DbContext, paperId: number): number {
  const row = ctx.raw
    .prepare('SELECT COUNT(*) AS c FROM paper_questions WHERE paper_id = ?')
    .get(`fenbi-xingce-${paperId}`) as { c: number };
  return row.c;
}
