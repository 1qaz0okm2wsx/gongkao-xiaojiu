/**
 * tests/securityHardening.test.ts — S-3 / S-8 / S-9 回归（真实文件 + 真实 SQLite）。
 *
 * 覆盖：
 * - S-3：内容包 manifest.packId 路径穿越（verify / import / repo 解析共用 isValidContentPackId）；
 *        合法 packId 的 PDF 仍能持久化到 userData/content-assets/<packId>/ 并可由 resolvePaperPdf 打开。
 * - S-8：source:setRoot 拒绝空/磁盘根/坏 catalog，坏 catalog 不覆盖已配置根与已有索引；
 *        源 JSON 路径越界（../、绝对路径、junction 逃逸）不会读取根外文件；
 *        被篡改的 source_question_index.json_path 在回源修复前复检包含关系（不读根外文件）。
 * - S-9：AssetStore 资产索引里的 entry.file 只允许资产目录内的单段文件名，拒绝 ../、绝对路径、
 *        目录链接/符号链接逃逸；篡改 index.json 不会把任意本地文件 base64 嵌进题目内容；
 *        合法缓存条目仍被正常复用（不触发重新下载）。
 */
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContentPackManifest, ContentPackPaper, QuestionImportDto } from '@shared/types';

const { appRef } = vi.hoisted(() => ({ appRef: { userData: '' } }));

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => process.cwd(),
    getPath: (name?: string) => (name === 'userData' ? appRef.userData : '')
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() }
}));

import { closeDb, getDb, type DbContext } from '@main/db/client';
import {
  importContentPackFromDirectory,
  isValidContentPackId,
  verifyContentPackDirectory
} from '@main/services/contentPackService';
import {
  auditQuestions,
  getConfiguredSourceRoot,
  importSourcePapers,
  isSafeAssetFileName,
  listShenlunSourcePapers,
  refreshSourceIndex,
  resolveAssetFile,
  resolvePaperPdf,
  setSourceRoot
} from '@main/services/sourceLibraryService';

const STARTER_DIR = path.join(process.cwd(), 'tests', 'fixtures', 'starter');

const PAPER_ID = 900001;
const Q1 = 9000011;
const Q2 = 9000012;

let tmpDir: string;
let userData: string;
let assetDir: string;
let sourceRoot: string;

/* ============================== 源题库夹具（真实粉笔题面最小样例） ============================== */

function sourceBundle(imgSrc?: string, stemPrefix = ''): unknown {
  const img = imgSrc === undefined ? '' : `<p><img src="${imgSrc}"></p>`;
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
            `${img}${stemPrefix}` +
            '<p>传统的文化消费偏重实体，逛书店、看展览、听戏剧……而随着数字技术的发展，文化消费的形态正在发生深刻变化：线上音乐会、云展览、数字阅读……足不出户即可享受文化大餐。这段文字意在说明：</p>',
          material: null,
          difficulty: 4,
          accessories: [
            {
              type: 101,
              options: [
                '数字技术改变了文化消费的形态',
                '实体文化消费已经过时',
                '线上文化消费的质量更高',
                '应当大力发展数字技术产业'
              ]
            }
          ],
          correctAnswer: { choice: '0', type: 201 },
          solution:
            '<p>文段先陈述传统实体文化消费，再用“而”转折引出重点：数字技术使文化消费形态发生深刻变化。故正确答案为A。</p>',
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
            {
              type: 101,
              options: ['有无相生，难易相成，长短相形', '祸兮福所倚，福兮祸所伏', '物必先腐，而后虫生', '贵上极则反贱，贱下极则反贵']
            }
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

function basePaper(): Record<string, unknown> {
  return {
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
  };
}

interface WriteSourceOptions {
  paperOverrides?: Record<string, unknown>;
  imgSrc?: string;
}

function writeSourceRoot(options: WriteSourceOptions = {}): void {
  const folder = path.join(sourceRoot, '测试', '2026');
  mkdirSync(folder, { recursive: true });
  const catalog = {
    generatedAt: '2026-11-28T00:00:00.000Z',
    totalPapers: 1,
    totalQuestions: 2,
    groups: { 省考: 1 },
    papers: [{ ...basePaper(), ...(options.paperOverrides ?? {}) }],
    structure: ''
  };
  writeFileSync(path.join(sourceRoot, 'catalog.json'), JSON.stringify(catalog, null, 2), 'utf8');
  writeFileSync(
    path.join(folder, '2026 测试 省考-900001.json'),
    JSON.stringify(sourceBundle(options.imgSrc), null, 2),
    'utf8'
  );
}

function countRows(ctx: DbContext, table: string): number {
  const row = ctx.raw.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number };
  return row.c;
}

function sourceIndexCount(ctx: DbContext): number {
  return countRows(ctx, 'source_question_index');
}

/**
 * 在 Windows 上创建文件符号链接需要管理员/开发者模式，但目录 junction 普通用户可用。
 * 这里统一用目录链接模拟「根内路径实际指向根外目录」的逃逸。
 */
function tryMakeDirLink(target: string, linkPath: string): boolean {
  try {
    symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    return existsSync(linkPath);
  } catch {
    return false;
  }
}

/* ============================== 内容包辅助 ============================== */

/** 逐文件复制目录：避开 cpSync(recursive) 在本机 Vitest worker 中触发的进程退出。 */
function copyDirSync(src: string, dest: string): void {
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDirSync(from, to);
    else copyFileSync(from, to);
  }
}

function readStarterManifest(): ContentPackManifest {
  return JSON.parse(readFileSync(path.join(STARTER_DIR, 'manifest.json'), 'utf8')) as ContentPackManifest;
}

function copyStarterWithManifest(dir: string, mutate: (manifest: Record<string, unknown>) => void): void {
  copyDirSync(STARTER_DIR, dir);
  const manifestPath = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
  mutate(manifest);
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
}

function writePack(
  dir: string,
  dtos: QuestionImportDto[],
  options: { packId: string; papers?: ContentPackPaper[]; pdfs?: Record<string, string> }
): void {
  mkdirSync(dir, { recursive: true });
  const file = 'shard-0001.json';
  const buffer = Buffer.from(JSON.stringify(dtos), 'utf8');
  writeFileSync(path.join(dir, file), buffer);
  for (const [rel, content] of Object.entries(options.pdfs ?? {})) {
    const dest = path.join(dir, ...rel.split('/'));
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, content, 'utf8');
  }
  const manifest: ContentPackManifest = {
    format: 'gongkao-content-pack',
    formatVersion: 1,
    packId: options.packId,
    name: '测试内容包',
    version: '1.0.0',
    createdAt: '2026-12-30T00:00:00.000Z',
    questionCount: dtos.length,
    shards: [
      { file, count: dtos.length, sha256: createHash('sha256').update(buffer).digest('hex') }
    ],
    ...(options.papers !== undefined ? { papers: options.papers } : {})
  };
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
}

function starterFirstDto(): QuestionImportDto {
  const manifest = readStarterManifest();
  const shard = manifest.shards[0];
  if (shard === undefined) throw new Error('starter 包缺少分片');
  const dtos = JSON.parse(readFileSync(path.join(STARTER_DIR, shard.file), 'utf8')) as QuestionImportDto[];
  const dto = dtos[0];
  if (dto === undefined) throw new Error('starter 包分片为空');
  return dto;
}

/* ============================== 生命周期 ============================== */

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-hardening-'));
  userData = path.join(tmpDir, 'userData');
  mkdirSync(userData, { recursive: true });
  assetDir = path.join(tmpDir, 'source-assets');
  sourceRoot = path.join(tmpDir, '题库');
  appRef.userData = userData;
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'gongkao.db');
  process.env['GONGKAO_PERSONAL_DATA_DIR'] = path.join(tmpDir, 'personal');
  process.env['GONGKAO_ASSET_CACHE_DIR'] = assetDir;
  delete process.env['GONGKAO_SOURCE_LIBRARY_ROOT'];
});

afterEach(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  delete process.env['GONGKAO_PERSONAL_DATA_DIR'];
  delete process.env['GONGKAO_ASSET_CACHE_DIR'];
  rmSync(tmpDir, { recursive: true, force: true });
});

/* ============================== S-3 ============================== */

describe('S-3 内容包 packId 校验（路径穿越防护）', () => {
  it('isValidContentPackId：只接受安全的单段 packId', () => {
    for (const ok of ['starter', 's3-pack', 'a.b_c-1', 'A1', 'x'.repeat(80)]) {
      expect(isValidContentPackId(ok), ok).toBe(true);
    }
    const bad = [
      '',
      ' ',
      '.',
      '..',
      '../escape',
      '..\\escape',
      'a/b',
      'a\\b',
      'C:evil',
      'a b',
      '中文',
      'trailing.',
      '.hidden.',
      'x'.repeat(81),
      '../../../../Desktop/victim'
    ];
    for (const value of bad) {
      expect(isValidContentPackId(value), JSON.stringify(value)).toBe(false);
    }
  });

  it('verifyContentPackDirectory 拒绝穿越型 packId，合法 packId 仍通过', () => {
    const badValues = ['../../escape', '..\\..\\escape', '..', 'a/b', 'x.'];
    for (const bad of badValues) {
      const dir = path.join(tmpDir, `bad-${createHash('sha1').update(bad).digest('hex')}`);
      copyStarterWithManifest(dir, (manifest) => {
        manifest['packId'] = bad;
      });
      expect(() => verifyContentPackDirectory(dir), bad).toThrow(/packId 不合法/);
    }
    const goodDir = path.join(tmpDir, 'good-pack');
    copyStarterWithManifest(goodDir, (manifest) => {
      manifest['packId'] = 'starter.copy-v2';
    });
    const verified = verifyContentPackDirectory(goodDir);
    expect(verified.manifest.packId).toBe('starter.copy-v2');
    expect(verified.manifest.questionCount).toBe(18);
  });

  it('importContentPackFromDirectory 拒绝穿越型 packId：不写库、不向 userData 之外写文件', async () => {
    const packDir = path.join(tmpDir, 'evil-pack');
    copyStarterWithManifest(packDir, (manifest) => {
      manifest['packId'] = '../../escape';
    });
    const victimDir = path.join(tmpDir, 'escape');
    const ctx = getDb();
    await expect(
      importContentPackFromDirectory(ctx, packDir, { source: 'directory' })
    ).rejects.toThrow(/packId 不合法/);
    expect(countRows(ctx, 'questions')).toBe(0);
    expect(existsSync(victimDir)).toBe(false);
    // userData/content-assets 不应出现由恶意 packId 逃逸出去的目录
    expect(existsSync(path.join(tmpDir, 'escape.pdf'))).toBe(false);
  });

  it('合法 packId 的 PDF 仍持久化到 userData/content-assets/<packId>/ 并可由 resolvePaperPdf 打开', async () => {
    const dto = starterFirstDto();
    const packDir = path.join(tmpDir, 'valid-pack');
    const pdfContent = '%PDF-1.4\n% test pack original paper\n';
    const paper: ContentPackPaper = {
      id: 's3-test-paper',
      source: '2026 测试省考 行测卷',
      year: 2026,
      region: '测试',
      examType: '省考',
      variant: '',
      difficulty: 4,
      questionCount: 1,
      chapters: [{ name: '政治理论', questionCount: 1 }],
      pdfFile: 'pdf/original.pdf',
      questionIds: [String(dto.externalId)]
    };
    writePack(packDir, [dto], {
      packId: 's3-pack',
      papers: [paper],
      pdfs: { 'pdf/original.pdf': pdfContent }
    });
    const ctx = getDb();
    const result = await importContentPackFromDirectory(ctx, packDir, { source: 'directory' });
    expect(result.imported).toBe(1);
    expect(result.failures ?? []).toEqual([]);

    const destPdf = path.join(userData, 'content-assets', 's3-pack', 'pdf', 'original.pdf');
    expect(existsSync(destPdf)).toBe(true);
    expect(readFileSync(destPdf, 'utf8')).toBe(pdfContent);

    const row = ctx.raw.prepare('SELECT pdf_file FROM papers WHERE id = ?').get('s3-test-paper') as
      | { pdf_file: string | null }
      | undefined;
    expect(row?.pdf_file).toBe('content-assets/s3-pack/pdf/original.pdf');
    const resolved = resolvePaperPdf(ctx, 's3-test-paper');
    expect(resolved).not.toBeNull();
    expect(path.resolve(resolved as string)).toBe(path.resolve(destPdf));
  });
});

/* ============================== S-8 ============================== */

describe('S-8 源题库根目录与源文件包含性复检', () => {
  it('setSourceRoot 拒绝空路径 / NUL / 磁盘根 / 无 catalog 目录', () => {
    const ctx = getDb();
    expect(() => setSourceRoot(ctx, '')).toThrow(/源题库目录不合法/);
    expect(() => setSourceRoot(ctx, '   ')).toThrow(/源题库目录不合法/);
    expect(() => setSourceRoot(ctx, `${tmpDir}\0evil`)).toThrow(/源题库目录不合法/);
    expect(() => setSourceRoot(ctx, path.parse(process.cwd()).root)).toThrow(/磁盘根目录/);
    const emptyDir = path.join(tmpDir, 'empty-dir');
    mkdirSync(emptyDir, { recursive: true });
    expect(() => setSourceRoot(ctx, emptyDir)).toThrow(/没有找到 catalog\.json/);
    expect(getConfiguredSourceRoot(ctx)).toBeNull();
  });

  it('坏 catalog.json 不能覆盖已配置的源根，也不能清空已有索引', () => {
    writeSourceRoot();
    const ctx = getDb();
    const stored = setSourceRoot(ctx, sourceRoot);
    expect(stored).toBeTruthy();
    const indexed = refreshSourceIndex(ctx);
    expect(indexed.indexed).toBe(2);
    expect(sourceIndexCount(ctx)).toBe(2);

    const badRoot = path.join(tmpDir, 'bad-root');
    mkdirSync(badRoot, { recursive: true });
    writeFileSync(path.join(badRoot, 'catalog.json'), '{ not valid json', 'utf8');
    expect(() => setSourceRoot(ctx, badRoot)).toThrow(/catalog\.json 校验失败/);
    expect(getConfiguredSourceRoot(ctx)).toBe(stored);
    expect(sourceIndexCount(ctx)).toBe(2);

    // 结构不正确的 catalog 同样被拒绝
    writeFileSync(path.join(badRoot, 'catalog.json'), JSON.stringify({ papers: 'oops' }), 'utf8');
    expect(() => setSourceRoot(ctx, badRoot)).toThrow(/catalog\.json 校验失败/);
    expect(getConfiguredSourceRoot(ctx)).toBe(stored);
    expect(sourceIndexCount(ctx)).toBe(2);
  });

  it('catalog.json 试卷路径越界（../ 或绝对路径）会被拒绝导入', async () => {
    const outsideFile = path.join(tmpDir, 'outside.json');
    writeFileSync(outsideFile, JSON.stringify(sourceBundle()), 'utf8');
    const ctx = getDb();
    for (const jsonFile of ['../../../outside.json', outsideFile]) {
      rmSync(sourceRoot, { recursive: true, force: true });
      writeSourceRoot({ paperOverrides: { jsonFile } });
      setSourceRoot(ctx, sourceRoot);
      const result = await importSourcePapers(ctx, [PAPER_ID]);
      expect(result.failedPapers, jsonFile).toBe(1);
      expect(result.failures[0]?.reason ?? '', jsonFile).toMatch(/路径越界/);
      expect(countRows(ctx, 'questions'), jsonFile).toBe(0);
    }
  });

  it('根内 JSON 通过目录链接指向根外时，导入拒绝读取根外文件', async () => {
    writeSourceRoot({ paperOverrides: { jsonFile: 'evil/evil.json' } });
    const outsideDir = path.join(tmpDir, 'outside');
    mkdirSync(outsideDir, { recursive: true });
    const outsideBundle = sourceBundle(undefined, 'OUTSIDE-STOLEN ') as {
      solutions: { solutions: Array<{ content: string }> };
    };
    writeFileSync(path.join(outsideDir, 'evil.json'), JSON.stringify(outsideBundle), 'utf8');
    if (!tryMakeDirLink(outsideDir, path.join(sourceRoot, '测试', '2026', 'evil'))) return;

    const ctx = getDb();
    setSourceRoot(ctx, sourceRoot);
    const result = await importSourcePapers(ctx, [PAPER_ID]);
    expect(result.failedPapers).toBe(1);
    expect(result.failures[0]?.reason ?? '').toMatch(/源文件路径越界/);
    expect(countRows(ctx, 'questions')).toBe(0);
  });

  it('被篡改的 source_question_index.json_path 在回源修复时被拒绝（相对穿越 / 绝对路径 / 目录链接）', async () => {
    writeSourceRoot();
    const ctx = getDb();
    setSourceRoot(ctx, sourceRoot);
    await importSourcePapers(ctx, [PAPER_ID]);
    expect(refreshSourceIndex(ctx).indexed).toBe(2);

    const outsideDir = path.join(tmpDir, 'outside');
    mkdirSync(outsideDir, { recursive: true });
    const outsideBundle = sourceBundle(undefined, 'OUTSIDE-STOLEN ') as {
      solutions: { solutions: Array<{ content: string }> };
    };
    writeFileSync(path.join(outsideDir, 'evil.json'), JSON.stringify(outsideBundle), 'utf8');
    // 相对 sourceRoot 的 ../evil-outside.json 真实存在：旧代码会直接读它并把 OUTSIDE-STOLEN 写回题干
    const outsideJson = path.join(tmpDir, 'evil-outside.json');
    writeFileSync(outsideJson, JSON.stringify(outsideBundle), 'utf8');

    const q1 = ctx.raw.prepare('SELECT id FROM questions WHERE external_id = ?').get(String(Q1)) as
      | { id: string }
      | undefined;
    expect(q1).toBeDefined();
    const q1Id = q1?.id ?? '';
    const clearStem = (): void => {
      ctx.raw.prepare('UPDATE questions SET stem = ? WHERE id = ?').run('', q1Id);
    };
    const tamperIndex = (jsonPath: string): void => {
      const info = ctx.raw
        .prepare('UPDATE source_question_index SET json_path = ? WHERE external_id = ?')
        .run(jsonPath, String(Q1));
      expect(info.changes).toBe(1);
    };
    const stemOf = (): string =>
      (ctx.raw.prepare('SELECT stem FROM questions WHERE id = ?').get(q1Id) as { stem: string }).stem;

    // 1) 相对穿越（目标文件真实存在）
    clearStem();
    tamperIndex('../evil-outside.json');
    let audit = await auditQuestions(ctx, { questionId: q1Id, repair: true });
    expect(audit.repaired).toBe(0);
    expect(audit.unresolved).toBeGreaterThan(0);
    expect(audit.details.some((d) => /越界|不合法/.test(d.message ?? ''))).toBe(true);
    expect(stemOf()).not.toContain('OUTSIDE-STOLEN');

    // 2) 绝对路径
    clearStem();
    tamperIndex(outsideJson);
    audit = await auditQuestions(ctx, { questionId: q1Id, repair: true });
    expect(audit.repaired).toBe(0);
    expect(audit.details.some((d) => (d.message ?? '').includes('json_path 不合法'))).toBe(true);
    expect(stemOf()).not.toContain('OUTSIDE-STOLEN');

    // 3) 根内路径经目录链接逃逸到根外
    const linkPath = path.join(sourceRoot, '测试', '2026', 'evil');
    if (tryMakeDirLink(outsideDir, linkPath)) {
      clearStem();
      tamperIndex(path.relative(sourceRoot, path.join(linkPath, 'evil.json')));
      audit = await auditQuestions(ctx, { questionId: q1Id, repair: true });
      expect(audit.repaired).toBe(0);
      expect(audit.details.some((d) => (d.message ?? '').includes('源文件路径越界'))).toBe(true);
      expect(stemOf()).not.toContain('OUTSIDE-STOLEN');
    }
  });
});

/* ============================== S-9 ============================== */

describe('S-9 AssetStore 资产索引 entry.file 校验', () => {
  it('isSafeAssetFileName 只允许单段文件名', () => {
    for (const ok of ['abc.png', 'a-b_c.1.jpg', 'deadbeef.webp']) {
      expect(isSafeAssetFileName(ok), ok).toBe(true);
    }
    const bad: unknown[] = [
      '',
      '.',
      '..',
      '../secret.txt',
      '..\\secret.txt',
      'sub/a.png',
      'sub\\a.png',
      '/etc/passwd',
      'C:\\Windows\\win.ini',
      'C:secret.txt',
      'a\0b.png',
      'a'.repeat(256),
      null,
      undefined,
      123
    ];
    for (const value of bad) {
      expect(isSafeAssetFileName(value), String(value)).toBe(false);
    }
  });

  it('resolveAssetFile 拒绝穿越、绝对路径与目录链接逃逸，合法条目返回目录内绝对路径', () => {
    mkdirSync(assetDir, { recursive: true });
    const secret = path.join(tmpDir, 'secret.txt');
    writeFileSync(secret, 'LOCAL-SECRET', 'utf8');
    const good = path.join(assetDir, 'good.png');
    writeFileSync(good, 'x');
    writeFileSync(path.join(assetDir, 'inner.txt'), 'inner');

    expect(resolveAssetFile(assetDir, '../secret.txt')).toBeNull();
    expect(resolveAssetFile(assetDir, secret)).toBeNull();
    expect(resolveAssetFile(assetDir, '..')).toBeNull();
    expect(resolveAssetFile(assetDir, 'sub/inner.txt')).toBeNull();
    expect(path.resolve(resolveAssetFile(assetDir, 'good.png') ?? '')).toBe(path.resolve(good));

    const outsideDir = path.join(tmpDir, 'outside-dir');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(path.join(outsideDir, 'inside.png'), 'outside');
    if (tryMakeDirLink(outsideDir, path.join(assetDir, 'link.png'))) {
      expect(resolveAssetFile(assetDir, 'link.png')).toBeNull();
    }
    // 符号链接（允许创建符号链接的平台）：指向外部文件的合法文件名同样被拒绝
    try {
      const symlinkPath = path.join(assetDir, 'sym.png');
      symlinkSync(secret, symlinkPath, 'file');
      if (lstatSync(symlinkPath).isSymbolicLink()) {
        expect(resolveAssetFile(assetDir, 'sym.png')).toBeNull();
      }
    } catch {
      // Windows 无符号链接权限：目录链接用例已覆盖 realpath 逃逸
    }
  });

  it('篡改 index.json 指向资产目录外文件：不会读取本地文件嵌入题目，导入明确失败', async () => {
    const secretText = 'LOCAL-FILE-SECRET-9f3a';
    const secretPath = path.join(tmpDir, 'secret.txt');
    writeFileSync(secretPath, secretText, 'utf8');
    mkdirSync(assetDir, { recursive: true });
    writeFileSync(
      path.join(assetDir, 'index.json'),
      JSON.stringify([
        {
          url: 'http://127.0.0.1/a.png',
          // 相对 userData/source-assets 的 ../secret.txt 即 tmpDir/secret.txt
          file: '../secret.txt',
          type: 'image/png',
          size: secretText.length,
          sha256: ''
        }
      ]),
      'utf8'
    );
    writeSourceRoot({ imgSrc: 'http://127.0.0.1/a.png' });

    const ctx = getDb();
    setSourceRoot(ctx, sourceRoot);
    const result = await importSourcePapers(ctx, [PAPER_ID]);
    // 条目被拒绝 → 需要下载 → 本机地址下载被 SSRF 守卫拒绝 → 整卷导入失败且不写库
    expect(result.failedPapers).toBe(1);
    expect(result.failures[0]?.reason ?? '').toMatch(/图片下载失败/);
    expect(countRows(ctx, 'questions')).toBe(0);
    const leaked = Buffer.from(secretText, 'utf8').toString('base64');
    const allStems = ctx.raw.prepare('SELECT stem FROM questions').all() as Array<{ stem: string }>;
    expect(allStems.some((row) => row.stem.includes(leaked))).toBe(false);
    // 源目录仍保持只读：不向源目录写缓存
    expect(existsSync(path.join(sourceRoot, '.build'))).toBe(false);
  });

  it('合法缓存条目仍被复用：导入直接内嵌 data URI，不触发重新下载', async () => {
    mkdirSync(assetDir, { recursive: true });
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]);
    writeFileSync(path.join(assetDir, 'cached.png'), pngBytes);
    writeFileSync(
      path.join(assetDir, 'index.json'),
      JSON.stringify([
        {
          url: 'http://127.0.0.1/cached.png',
          file: 'cached.png',
          type: 'image/png',
          size: pngBytes.length,
          sha256: createHash('sha256').update(pngBytes).digest('hex')
        }
      ]),
      'utf8'
    );
    writeSourceRoot({ imgSrc: 'http://127.0.0.1/cached.png' });

    const ctx = getDb();
    setSourceRoot(ctx, sourceRoot);
    const result = await importSourcePapers(ctx, [PAPER_ID]);
    expect(result.failedPapers).toBe(0);
    expect(result.importedQuestions).toBe(2);
    const row = ctx.raw.prepare('SELECT stem FROM questions WHERE external_id = ?').get(String(Q1)) as
      | { stem: string }
      | undefined;
    expect(row?.stem).toContain(
      `data:image/png;base64,${pngBytes.toString('base64')}`
    );
  });
});

/* ============================== PDF 路径 / 申论 catalog 纵深加固 ============================== */

function writeShenlunCatalog(root: string, pdfFile: string): void {
  const folder = path.join(root, '测试', '2026');
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    path.join(root, 'catalog.json'),
    JSON.stringify(
      {
        generatedAt: '2026-12-30T00:00:00.000Z',
        totalPapers: 1,
        totalQuestions: 0,
        groups: { 省考: 1 },
        structure: '',
        papers: [
          {
            paperId: 97,
            combineKey: 'shenlun-test',
            rawName: '2026年测试省考《申论》题',
            year: 2026,
            group: '省考',
            region: '测试',
            folderRegion: '测试',
            difficulty: 3,
            source: '2026 测试 申论',
            variant: '',
            questionCount: 0,
            timeSeconds: 3600,
            chapters: [{ name: '申论', questionCount: 0 }],
            questionIds: [],
            folder: '测试/2026',
            pdfFile,
            labels: ['测试']
          }
        ]
      },
      null,
      2
    ),
    'utf8'
  );
}

describe('PDF 路径包含性 realpath 复核（resolvePaperPdf / persistPackPdfs / catalogPaperFor）', () => {
  it('源题库根内目录链接指向根外 PDF：upsertPaper 不落盘，resolvePaperPdf 拒绝', async () => {
    writeSourceRoot({ paperOverrides: { pdfFile: 'pdf/paper.pdf' } });
    const outsideDir = path.join(tmpDir, 'pdf-outside');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(path.join(outsideDir, 'paper.pdf'), '%PDF-1.4 outside', 'utf8');
    if (!tryMakeDirLink(outsideDir, path.join(sourceRoot, '测试', '2026', 'pdf'))) return;

    const ctx = getDb();
    setSourceRoot(ctx, sourceRoot);
    await importSourcePapers(ctx, [PAPER_ID]);
    const paperDbId = `fenbi-xingce-${PAPER_ID}`;
    const stored = ctx.raw.prepare('SELECT pdf_file FROM papers WHERE id = ?').get(paperDbId) as
      | { pdf_file: string | null }
      | undefined;
    expect(stored?.pdf_file ?? null).toBeNull();
    // 即使旧库已存了相对路径，打开前也会在 realpath 复核时拒绝
    ctx.raw.prepare('UPDATE papers SET pdf_file = ? WHERE id = ?').run('pdf/paper.pdf', paperDbId);
    expect(resolvePaperPdf(ctx, paperDbId)).toBeNull();
  });

  it('content-assets 内经目录链接指向外部 PDF：resolvePaperPdf 拒绝', () => {
    const ctx = getDb();
    const packAssets = path.join(userData, 'content-assets', 'pack');
    mkdirSync(packAssets, { recursive: true });
    const outsideDir = path.join(tmpDir, 'assets-outside');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(path.join(outsideDir, 'x.pdf'), '%PDF-1.4 outside', 'utf8');
    if (!tryMakeDirLink(outsideDir, path.join(packAssets, 'pdf'))) return;

    ctx.raw
      .prepare(
        'INSERT INTO papers (id, source, pdf_file, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run('link-paper', 'link-source', 'content-assets/pack/pdf/x.pdf', 1, 1);
    expect(resolvePaperPdf(ctx, 'link-paper')).toBeNull();
  });

  it('内容包源 PDF 经目录链接指向包外：不复制到 content-assets，导入不崩', async () => {
    const packDir = path.join(tmpDir, 'link-pack');
    const dto = starterFirstDto();
    const paper: ContentPackPaper = {
      id: 'c-pack-paper',
      source: '2026 测试省考 行测卷 C',
      year: 2026,
      region: '测试',
      examType: '省考',
      variant: '',
      difficulty: 4,
      questionCount: 1,
      chapters: [{ name: '政治理论', questionCount: 1 }],
      pdfFile: 'pdf/orig.pdf',
      questionIds: [String(dto.externalId)]
    };
    writePack(packDir, [dto], { packId: 'c-pack', papers: [paper] });
    const outsideDir = path.join(tmpDir, 'c-pack-outside');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(path.join(outsideDir, 'orig.pdf'), '%PDF-1.4 outside-source', 'utf8');
    if (!tryMakeDirLink(outsideDir, path.join(packDir, 'pdf'))) return;

    const ctx = getDb();
    const result = await importContentPackFromDirectory(ctx, packDir, { source: 'directory' });
    expect(result.imported).toBe(1);
    expect(existsSync(path.join(userData, 'content-assets', 'c-pack', 'pdf', 'orig.pdf'))).toBe(
      false
    );
    expect(resolvePaperPdf(ctx, 'c-pack-paper')).toBeNull();
  });

  it('申论卷 PDF 从申论 catalog 解析（不按 source 错配成行测 PDF）', () => {
    // 行测 catalog 故意放一条同 source 的卷与可行 PDF，旧实现按 source 匹配会错开它
    writeSourceRoot({ paperOverrides: { source: '2026 测试 申论', pdfFile: 'paper.pdf' } });
    writeFileSync(path.join(sourceRoot, '测试', '2026', 'paper.pdf'), '%PDF-1.4 xingce-wrong', 'utf8');
    const shenlunRoot = path.join(tmpDir, '申论');
    writeShenlunCatalog(shenlunRoot, 'paper.pdf');
    const shenlunPdf = path.join(shenlunRoot, '测试', '2026', 'paper.pdf');
    writeFileSync(shenlunPdf, '%PDF-1.4 shenlun-right', 'utf8');

    const ctx = getDb();
    setSourceRoot(ctx, sourceRoot);
    ctx.raw
      .prepare(
        'INSERT INTO papers (id, source, pdf_file, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run('fenbi-shenlun-97', '2026 测试 申论', 'paper.pdf', 1, 1);
    const resolved = resolvePaperPdf(ctx, 'fenbi-shenlun-97');
    expect(resolved).not.toBeNull();
    expect(path.resolve(resolved as string)).toBe(path.resolve(shenlunPdf));
  });

  it('申论 catalog 的 PDF 经目录链接逃出申论根 → 拒绝', () => {
    writeSourceRoot();
    const shenlunRoot = path.join(tmpDir, '申论');
    writeShenlunCatalog(shenlunRoot, 'pdfdir/paper.pdf');
    const outsideDir = path.join(tmpDir, 'shenlun-outside');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(path.join(outsideDir, 'paper.pdf'), '%PDF-1.4 outside', 'utf8');
    if (!tryMakeDirLink(outsideDir, path.join(shenlunRoot, '测试', '2026', 'pdfdir'))) return;

    const ctx = getDb();
    setSourceRoot(ctx, sourceRoot);
    ctx.raw
      .prepare(
        'INSERT INTO papers (id, source, pdf_file, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run('fenbi-shenlun-97', '2026 测试 申论', 'pdfdir/paper.pdf', 1, 1);
    expect(resolvePaperPdf(ctx, 'fenbi-shenlun-97')).toBeNull();
  });

  it('同级申论根校验使用 isValidSourceRoot：catalog.json 不是常规文件时不再当作申论根', () => {
    writeSourceRoot();
    const ctx = getDb();
    setSourceRoot(ctx, sourceRoot);
    const shenlunRoot = path.join(tmpDir, '申论');
    writeShenlunCatalog(shenlunRoot, 'paper.pdf');
    expect(listShenlunSourcePapers(ctx)).toHaveLength(1);

    rmSync(path.join(shenlunRoot, 'catalog.json'), { force: true });
    const outsideDir = path.join(tmpDir, 'shenlun-catalog-outside');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(
      path.join(outsideDir, 'catalog.json'),
      JSON.stringify({ papers: [] }),
      'utf8'
    );
    if (!tryMakeDirLink(outsideDir, path.join(shenlunRoot, 'catalog.json'))) return;
    expect(listShenlunSourcePapers(ctx)).toEqual([]);
  });
});
