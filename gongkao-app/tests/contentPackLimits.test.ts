/**
 * tests/contentPackLimits.test.ts — S-10 内容包 manifest / 分片规模上限（真实 starter 夹具）。
 *
 * 全部通过 verifyContentPackDirectory 的 limits 参数注入更小上限或真实字节边界，不复制大文件。
 */
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

import { verifyContentPackDirectory } from '@main/services/contentPackService';
import {
  DEFAULT_CONTENT_PACK_LIMITS,
  type ContentPackLimits
} from '@main/services/contentPackLimits';

const STARTER_DIR = path.join(process.cwd(), 'tests', 'fixtures', 'starter');
const starterManifestText = readFileSync(path.join(STARTER_DIR, 'manifest.json'), 'utf8');
const starterShardFile = 'shard-0001.json';
const starterShardBytes = readFileSync(path.join(STARTER_DIR, starterShardFile)).byteLength;

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-pack-limits-'));
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function limitsWith(overrides: Partial<ContentPackLimits>): ContentPackLimits {
  return { ...DEFAULT_CONTENT_PACK_LIMITS, ...overrides };
}

/** 用修改后的 manifest 建一个临时内容包目录（分片直接复制 starter 的合法分片，sha/count 不变） */
let packSeq = 0;
function writePack(manifest: Record<string, unknown>): string {
  packSeq += 1;
  const dir = path.join(tmpDir, `pack-${packSeq}`);
  mkdirSync(dir, { recursive: true });
  const steps = manifest['shards'] as Array<{ file: string }> | undefined;
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  for (const file of new Set((steps ?? []).map((s) => s.file))) {
    if (file === starterShardFile) copyFileSync(path.join(STARTER_DIR, file), path.join(dir, file));
  }
  return dir;
}

function starterManifest(): Record<string, unknown> {
  return JSON.parse(starterManifestText) as Record<string, unknown>;
}

function validPaper(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'p1',
    source: '2026 测试省考 行测卷',
    year: 2026,
    region: '测试',
    examType: '省考',
    variant: '',
    difficulty: 3,
    questionCount: 1,
    chapters: [{ name: '言语理解与表达', questionCount: 1 }],
    questionIds: ['q1'],
    ...overrides
  };
}

describe('S-10 默认上限不影响合法内容包', () => {
  it('starter 在默认上限下通过校验', () => {
    const verified = verifyContentPackDirectory(STARTER_DIR);
    expect(verified.manifest.questionCount).toBe(18);
    expect(DEFAULT_CONTENT_PACK_LIMITS.maxShardBytes).toBeGreaterThan(starterShardBytes);
    expect(DEFAULT_CONTENT_PACK_LIMITS.maxManifestBytes).toBeGreaterThan(
      Buffer.byteLength(starterManifestText)
    );
  });
});

describe('S-10 manifest 规模上限', () => {
  it('manifest 字节超过 maxManifestBytes → 拒绝', () => {
    expect(() =>
      verifyContentPackDirectory(STARTER_DIR, undefined, limitsWith({ maxManifestBytes: 200 }))
    ).toThrow(/manifest\.json 过大/);
  });

  it('题量超过 maxQuestions → 拒绝', () => {
    expect(() =>
      verifyContentPackDirectory(STARTER_DIR, undefined, limitsWith({ maxQuestions: 10 }))
    ).toThrow(/题量过大/);
  });

  it('分片数量超过 maxShards → 拒绝（在读取分片之前）', () => {
    const manifest = starterManifest();
    const shard = (manifest['shards'] as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    manifest['shards'] = [
      { ...shard, count: 6 },
      { ...shard, count: 6 },
      { ...shard, count: 6 }
    ];
    const dir = writePack(manifest);
    expect(() =>
      verifyContentPackDirectory(dir, undefined, limitsWith({ maxShards: 2 }))
    ).toThrow(/分片数量过多/);
  });

  it('单分片 count 超过 maxShardQuestions → 拒绝', () => {
    expect(() =>
      verifyContentPackDirectory(STARTER_DIR, undefined, limitsWith({ maxShardQuestions: 5 }))
    ).toThrow(/count 过大/);
  });

  it('试卷 / 章节 / questionIds 数量超过上限 → 拒绝', () => {
    const base = starterManifest();
    const withPapers = (papers: unknown[]): string => writePack({ ...base, papers });

    expect(() =>
      verifyContentPackDirectory(
        withPapers([validPaper(), validPaper({ id: 'p2' })]),
        undefined,
        limitsWith({ maxPapers: 1 })
      )
    ).toThrow(/试卷数量过多/);

    expect(() =>
      verifyContentPackDirectory(
        withPapers([
          validPaper({
            questionCount: 2,
            chapters: [
              { name: '言语理解与表达', questionCount: 1 },
              { name: '数量关系', questionCount: 1 }
            ]
          })
        ]),
        undefined,
        limitsWith({ maxPaperChapters: 1 })
      )
    ).toThrow(/章节数量过多/);

    expect(() =>
      verifyContentPackDirectory(
        withPapers([
          validPaper({
            questionCount: 2,
            chapters: [{ name: '言语理解与表达', questionCount: 2 }],
            questionIds: ['q1', 'q2', 'q3']
          })
        ]),
        undefined,
        limitsWith({ maxPaperQuestions: 2 })
      )
    ).toThrow(/questionIds 数量过多/);
  });
});

describe('S-10 分片字节上限', () => {
  it('字节数恰好等于 maxShardBytes 通过；少 1 字节 → /分片 shard-0001.json 过大/', () => {
    expect(() =>
      verifyContentPackDirectory(
        STARTER_DIR,
        undefined,
        limitsWith({ maxShardBytes: starterShardBytes })
      )
    ).not.toThrow();
    expect(() =>
      verifyContentPackDirectory(
        STARTER_DIR,
        undefined,
        limitsWith({ maxShardBytes: starterShardBytes - 1 })
      )
    ).toThrow(/分片 shard-0001\.json 过大/);
  });
});
