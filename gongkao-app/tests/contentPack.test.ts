/**
 * tests/contentPack.test.ts — 题库内容包校验 / 导入 / 数据库损坏恢复（真实文件 + 真实 SQLite）。
 *
 * 覆盖：
 * 1) 内置 starter 内容包校验（manifest / 18 题 / sha256 / 进度）；
 * 2) 篡改一个字节 → 校验失败且绝不写库；
 * 3) 幂等：重复导入 imported=0 / skipped=18，题库中只保留该批 18 个指纹；
 * 4) skip 策略不覆盖用户题干 / 答案 / 标签 / 作答记录；
 * 5) 分片之间取消：已导入分片保留，返回 cancelled=true；
 * 6) 非 SQLite 数据库 → 隔离旧库（改名保留）并新建库导入；
 * 7) seedOnly 种子包：非空题库不写入任何题，但记录 pack state。
 */
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContentPackManifest, ContentProgress, QuestionImportDto } from '@shared/types';

const { appPathRef } = vi.hoisted(() => ({ appPathRef: { value: process.cwd() } }));

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => appPathRef.value,
    getPath: () => ''
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() }
}));

import { closeDb, getDb, type DbContext } from '@main/db/client';
import {
  ensureBundledContentPacks,
  ensureProvenanceBackfill,
  importContentPackFromDirectory,
  importOrRecoverFromPackDirectory,
  requestContentCancel,
  verifyContentPackDirectory
} from '@main/services/contentPackService';
import { probeDatabaseHealth } from '@main/services/recoveryService';
import { computeDtoFingerprint } from '@main/services/fingerprint';
import { saveQuestion } from '@main/services/questionService';

const STARTER_DIR = path.join(process.cwd(), 'tests', 'fixtures', 'starter');

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-content-'));
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'gongkao.db');
  appPathRef.value = process.cwd();
});

afterEach(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  rmSync(tmpDir, { recursive: true, force: true });
});

function countQuestions(ctx: DbContext): number {
  const row = ctx.raw.prepare('SELECT COUNT(*) AS c FROM questions').get() as { c: number };
  return row.c;
}

/** 逐文件原生复制目录：避开 cpSync(recursive) 在本机 Vitest worker 中触发的进程退出。 */
function copyDirSync(src: string, dest: string): void {
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirSync(from, to);
    } else {
      copyFileSync(from, to);
    }
  }
}

interface WritePackOptions {
  packId?: string;
  version?: string;
  seedOnly?: boolean;
}

/** 用 DTO 分片写出一个合法内容包（sha256 自动计算） */
function writePack(
  dir: string,
  shardDtos: QuestionImportDto[][],
  options: WritePackOptions = {}
): ContentPackManifest {
  mkdirSync(dir, { recursive: true });
  const shards = shardDtos.map((dtos, index) => {
    const file = `shard-${String(index + 1).padStart(4, '0')}.json`;
    const buffer = Buffer.from(JSON.stringify(dtos), 'utf8');
    writeFileSync(path.join(dir, file), buffer);
    return {
      file,
      count: dtos.length,
      sha256: createHash('sha256').update(buffer).digest('hex')
    };
  });
  const manifest: ContentPackManifest = {
    format: 'gongkao-content-pack',
    formatVersion: 1,
    packId: options.packId ?? 'test-pack',
    name: '测试内容包',
    version: options.version ?? '1.0.0',
    createdAt: new Date().toISOString(),
    questionCount: shardDtos.reduce((sum, dtos) => sum + dtos.length, 0),
    shards,
    ...(options.seedOnly === true ? { seedOnly: true } : {})
  };
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return manifest;
}

/** 用内置 starter 的题目分片生成一个非 seedOnly 的正式包（便于验证 skip / 取消语义） */
function writeRegularPackFromStarter(dir: string, shardSizes: number[]): ContentPackManifest {
  const { shards } = verifyContentPackDirectory(STARTER_DIR);
  const all = shards.flat();
  const grouped: QuestionImportDto[][] = [];
  let offset = 0;
  for (const size of shardSizes) {
    grouped.push(all.slice(offset, offset + size));
    offset += size;
  }
  if (offset < all.length) grouped.push(all.slice(offset));
  return writePack(dir, grouped);
}

function insertUserQuestion(ctx: DbContext, dto: QuestionImportDto): void {
  const now = Date.now();
  const fingerprint = computeDtoFingerprint(dto);
  ctx.raw
    .prepare(
      `INSERT INTO questions (
         id, type, stem, options, correct_answer, explanation, module, sub_module,
         difficulty, source, year, fingerprint, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      'user-q',
      dto.type,
      dto.stem,
      dto.options === undefined ? null : JSON.stringify(dto.options),
      '["B"]',
      '用户自己的解析',
      'verbal',
      '用户考点',
      3,
      '用户来源',
      null,
      fingerprint,
      now,
      now
    );

  ctx.raw
    .prepare(`INSERT INTO tags (id, name, category) VALUES ('user-tag', '我的标签', 'custom')`)
    .run();
  ctx.raw
    .prepare(`INSERT INTO question_tags (question_id, tag_id) VALUES ('user-q', 'user-tag')`)
    .run();
  ctx.raw
    .prepare(
      `INSERT INTO practice_sessions (id, mode, title, question_ids, started_at, total_questions)
       VALUES ('user-s', 'sequential', '用户练习', '["user-q"]', ?, 1)`
    )
    .run(now);
  ctx.raw
    .prepare(
      `INSERT INTO answer_records (id, session_id, question_id, user_answer, is_correct, answered_at)
       VALUES ('user-r', 'user-s', 'user-q', '"B"', 0, ?)`
    )
    .run(now);
}

describe('内容包校验', () => {
  it('内置 starter：manifest 合法、18 题、sha256 通过、进度为 verify 阶段', () => {
    const events: ContentProgress[] = [];
    const { manifest, shards } = verifyContentPackDirectory(STARTER_DIR, (progress) =>
      events.push(progress)
    );

    expect(manifest.format).toBe('gongkao-content-pack');
    expect(manifest.formatVersion).toBe(1);
    expect(manifest.packId).toBe('starter');
    expect(manifest.questionCount).toBe(18);
    expect(manifest.seedOnly).toBe(true);
    expect(shards).toHaveLength(manifest.shards.length);

    const dtoTotal = shards.reduce((sum, dtos) => sum + dtos.length, 0);
    expect(dtoTotal).toBe(18);

    const firstShard = manifest.shards[0];
    expect(firstShard).toBeDefined();
    if (firstShard === undefined) throw new Error('starter 缺少分片');
    const buffer = readFileSync(path.join(STARTER_DIR, firstShard.file));
    expect(createHash('sha256').update(buffer).digest('hex')).toBe(firstShard.sha256);

    expect(events.length).toBeGreaterThan(0);
    expect(events.every((event) => event.stage === 'verify')).toBe(true);
    const last = events[events.length - 1];
    expect(last?.percent).toBe(100);
    expect(last?.message).toContain('校验通过');
  });

  it('篡改一个字节 → verify 抛错；导入被整包拒绝且不写库', async () => {
    const ctx = getDb();
    const { shards } = verifyContentPackDirectory(STARTER_DIR);
    const dto = shards[0]?.[0];
    if (dto === undefined) throw new Error('starter 题目为空');
    insertUserQuestion(ctx, dto);
    expect(countQuestions(ctx)).toBe(1);

    const tamperedDir = path.join(tmpDir, 'tampered-pack');
    copyDirSync(STARTER_DIR, tamperedDir);
    const shardPath = path.join(tamperedDir, 'shard-0001.json');
    const buffer = readFileSync(shardPath);
    // 只改一个字节（同时破坏 JSON 与 sha256）
    buffer[0] = buffer[0] === 0x5b ? 0x7b : 0x5b;
    writeFileSync(shardPath, buffer);

    expect(() => verifyContentPackDirectory(tamperedDir)).toThrow();
    await expect(
      importContentPackFromDirectory(ctx, tamperedDir, { source: 'directory' })
    ).rejects.toThrow();

    // 校验失败发生在写库之前
    expect(countQuestions(ctx)).toBe(1);
  });
});

describe('内容包导入', () => {
  it('幂等：首次 imported=18，再次 imported=0/skipped=18，指纹仍只有 18 条', async () => {
    const ctx = getDb();
    const packDir = path.join(tmpDir, 'regular-pack');
    writeRegularPackFromStarter(packDir, [18]);

    const first = await importContentPackFromDirectory(ctx, packDir, { source: 'directory' });
    expect(first).toMatchObject({
      packId: 'test-pack',
      version: '1.0.0',
      imported: 18,
      skipped: 0,
      total: 18,
      cancelled: false
    });

    const second = await importContentPackFromDirectory(ctx, packDir, { source: 'directory' });
    expect(second.imported).toBe(0);
    expect(second.skipped).toBe(18);
    expect(second.cancelled).toBe(false);

    expect(countQuestions(ctx)).toBe(18);
    const distinct = ctx.raw
      .prepare('SELECT COUNT(DISTINCT fingerprint) AS c FROM questions')
      .get() as { c: number };
    expect(distinct.c).toBe(18);

    const stateRow = ctx.raw
      .prepare('SELECT value FROM app_kv WHERE key = ?')
      .get('content.pack.test-pack') as { value: string } | undefined;
    expect(stateRow).toBeDefined();
    const state = JSON.parse(stateRow?.value ?? '{}') as Record<string, unknown>;
    expect(state['packId']).toBe('test-pack');
    expect(state['version']).toBe('1.0.0');
    expect(state['questionCount']).toBe(18);
  });

  it('skip 策略不覆盖用户题干 / 答案 / 解析 / 标签 / 作答记录', async () => {
    const ctx = getDb();
    const { shards } = verifyContentPackDirectory(STARTER_DIR);
    const dto = shards[0]?.[0];
    if (dto === undefined) throw new Error('starter 题目为空');
    insertUserQuestion(ctx, dto);

    const packDir = path.join(tmpDir, 'regular-pack');
    writeRegularPackFromStarter(packDir, [18]);

    const result = await importContentPackFromDirectory(ctx, packDir, { source: 'directory' });
    expect(result.imported).toBe(17);
    expect(result.skipped).toBe(1);
    expect(countQuestions(ctx)).toBe(18);

    const row = ctx.raw
      .prepare(
        `SELECT correct_answer, explanation, source FROM questions WHERE id = 'user-q'`
      )
      .get() as
      | { correct_answer: string; explanation: string; source: string }
      | undefined;
    expect(row).toBeDefined();
    expect(row?.correct_answer).toBe('["B"]');
    expect(row?.explanation).toBe('用户自己的解析');
    expect(row?.source).toBe('用户来源');

    const tags = ctx.raw
      .prepare(`SELECT COUNT(*) AS c FROM question_tags WHERE question_id = 'user-q'`)
      .get() as { c: number };
    const records = ctx.raw
      .prepare(`SELECT COUNT(*) AS c FROM answer_records WHERE question_id = 'user-q'`)
      .get() as { c: number };
    expect(tags.c).toBe(1);
    expect(records.c).toBe(1);

    const sameFingerprint = ctx.raw
      .prepare(`SELECT COUNT(*) AS c FROM questions WHERE fingerprint = ?`)
      .get(computeDtoFingerprint(dto)) as { c: number };
    expect(sameFingerprint.c).toBe(1);
  });

  it('编辑内容包题后再次导入同包：指纹不退化、整包仍能幂等跳过', async () => {
    const ctx = getDb();
    const packDir = path.join(tmpDir, 'reimport-pack');
    writeRegularPackFromStarter(packDir, [18]);
    const first = await importContentPackFromDirectory(ctx, packDir, { source: 'directory' });
    expect(first.imported).toBe(18);

    const row = ctx.raw
      .prepare(
        `SELECT id, external_id, fingerprint, stem, options, correct_answer, explanation,
                module, sub_module, difficulty, source, year, material, group_id
         FROM questions WHERE external_id = ?`
      )
      .get('19526238') as {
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
      material: string | null;
      group_id: string | null;
    };
    expect(row.external_id).toBe('19526238');

    const saved = saveQuestion(ctx, {
      id: row.id,
      type: 'single_choice',
      stem: row.stem,
      options: row.options !== null ? (JSON.parse(row.options) as Record<string, string>) : null,
      correctAnswer: (() => {
        const parsed: unknown = JSON.parse(row.correct_answer);
        return Array.isArray(parsed) ? (parsed as string[]) : [String(parsed)];
      })(),
      explanation: '用户编辑后的解析（不应改变内容包指纹）',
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
    const afterEdit = ctx.raw
      .prepare('SELECT fingerprint, external_id FROM questions WHERE id = ?')
      .get(row.id) as { fingerprint: string; external_id: string };
    expect(afterEdit.fingerprint).toBe(row.fingerprint);

    const second = await importContentPackFromDirectory(ctx, packDir, { source: 'directory' });
    expect(second.imported).toBe(0);
    expect(second.skipped).toBe(18);
    expect(countQuestions(ctx)).toBe(18);
  });

  it('溯源回填遇到分片损坏时安全降级，不阻断 content:status', () => {
    const ctx = getDb();
    const mockRoot = path.join(tmpDir, 'broken-provenance-app');
    const packDir = path.join(mockRoot, '历年试卷', '题库', '.build', '发布包', 'starter');
    copyDirSync(STARTER_DIR, packDir);
    const now = Date.now();
    ctx.raw
      .prepare('INSERT INTO papers (id, source, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('broken-paper', '损坏溯源卷', now, now);
    writeFileSync(path.join(packDir, 'shard-0001.json'), '{broken', 'utf8');
    appPathRef.value = mockRoot;

    expect(() => ensureProvenanceBackfill(ctx)).not.toThrow();
    expect(ensureProvenanceBackfill(ctx)).toMatchObject({ backfilled: false, questions: 0 });
    const flag = ctx.raw
      .prepare('SELECT value FROM app_kv WHERE key = ?')
      .get('source.provenance.v1');
    expect(flag).toBeUndefined();
  });

  it('并发 ensureBundled（StrictMode 双执行）共享同一次导入', async () => {
    const ctx = getDb();
    const mockRoot = path.join(tmpDir, 'concurrent-app');
    copyDirSync(STARTER_DIR, path.join(mockRoot, '历年试卷', '题库', '.build', '发布包', 'starter'));
    appPathRef.value = mockRoot;
    const progressA: string[] = [];
    const progressB: string[] = [];
    const [first, second] = await Promise.all([
      ensureBundledContentPacks(ctx, (progress) => progressA.push(progress.message)),
      ensureBundledContentPacks(ctx, (progress) => progressB.push(progress.message))
    ]);
    expect(first).toBe(second);
    expect(progressA.length).toBeGreaterThan(0);
    expect(progressB.length).toBeGreaterThan(0);
    expect(countQuestions(ctx)).toBe(18);
    const state = ctx.raw
      .prepare('SELECT value FROM app_kv WHERE key = ?')
      .get('content.pack.starter');
    expect(state).toBeDefined();
  });

  it('有失败题时不写 pack state；修复后同一版本可重试补齐', async () => {
    const ctx = getDb();
    const { shards } = verifyContentPackDirectory(STARTER_DIR);
    const all = shards.flat();
    const first = all[0];
    if (first === undefined) throw new Error('starter 题目为空');
    const packDir = path.join(tmpDir, 'failed-pack');
    // 一道题解析为空：校验通过（sha 正确），导入时语义校验失败。
    const broken = all.map((dto, index) =>
      index === 0 ? { ...dto, explanation: '' } : dto
    );
    writePack(packDir, [broken]);

    const failed = await importContentPackFromDirectory(ctx, packDir, { source: 'directory' });
    expect((failed.failures ?? []).length).toBeGreaterThan(0);
    expect(failed.imported).toBe(17);
    const stateBefore = ctx.raw
      .prepare('SELECT value FROM app_kv WHERE key = ?')
      .get('content.pack.test-pack');
    expect(stateBefore).toBeUndefined();

    // 用同 packId/version 修复后重试：已入库的 17 题 skip，只补失败题，并最终写 state。
    writePack(packDir, [all]);
    const retried = await importContentPackFromDirectory(ctx, packDir, { source: 'directory' });
    expect(retried.failures).toEqual([]);
    expect(retried.imported).toBe(1);
    expect(retried.skipped).toBeGreaterThanOrEqual(17);
    expect(countQuestions(ctx)).toBe(18);
    const stateAfter = ctx.raw
      .prepare('SELECT value FROM app_kv WHERE key = ?')
      .get('content.pack.test-pack') as { value: string } | undefined;
    expect(stateAfter).toBeDefined();
  });

  it('分片之间取消：已导入分片保留，返回 cancelled=true', async () => {
    const ctx = getDb();
    const packDir = path.join(tmpDir, 'cancel-pack');
    writeRegularPackFromStarter(packDir, [9, 9]);

    let cancel = false;
    const result = await importContentPackFromDirectory(ctx, packDir, {
      source: 'directory',
      shouldCancel: () => cancel,
      onProgress: (progress) => {
        if (progress.stage === 'import' && progress.percent >= 50) cancel = true;
      }
    });

    expect(result.cancelled).toBe(true);
    expect(result.total).toBe(18);
    expect(result.imported).toBe(9);
    expect(result.imported).toBeLessThan(result.total);
    expect(countQuestions(ctx)).toBe(9);

    // 取消不写 pack state（下次启动会重新幂等补齐）
    const stateRow = ctx.raw
      .prepare('SELECT value FROM app_kv WHERE key = ?')
      .get('content.pack.test-pack');
    expect(stateRow).toBeUndefined();
  });

  it('P2-55 取消收尾阶段为 cancelled（不再报成 done）', async () => {
    const ctx = getDb();
    const packDir = path.join(tmpDir, 'cancel-stage-pack');
    writeRegularPackFromStarter(packDir, [9, 9]);
    let cancel = false;
    const stages: string[] = [];
    const result = await importContentPackFromDirectory(ctx, packDir, {
      source: 'directory',
      shouldCancel: () => cancel,
      onProgress: (progress) => {
        stages.push(progress.stage);
        if (progress.stage === 'import' && progress.percent >= 50) cancel = true;
      }
    });
    expect(result.cancelled).toBe(true);
    expect(stages[stages.length - 1]).toBe('cancelled');
    expect(stages).not.toContain('done');
  });

  it('P2-55 校验阶段也响应取消：不导入任何题，返回 cancelled 且上次取消不污染后续导入', async () => {
    const ctx = getDb();
    const packDir = path.join(tmpDir, 'cancel-verify-pack');
    writeRegularPackFromStarter(packDir, [9, 9]);
    const stages: ContentProgress[] = [];
    let requested = false;
    const result = await importContentPackFromDirectory(ctx, packDir, {
      source: 'directory',
      onProgress: (progress) => {
        stages.push(progress);
        if (progress.stage === 'verify' && progress.current === 1 && !requested) {
          requested = true;
          requestContentCancel();
        }
      }
    });
    expect(result.cancelled).toBe(true);
    expect(result.imported).toBe(0);
    expect(countQuestions(ctx)).toBe(0);
    expect(stages[stages.length - 1]?.stage).toBe('cancelled');
    expect(stages.some((p) => p.stage === 'error')).toBe(false);

    const again = await importContentPackFromDirectory(ctx, packDir, { source: 'directory' });
    expect(again.cancelled).toBe(false);
    expect(again.imported).toBe(18);
    expect(countQuestions(ctx)).toBe(18);
  });
});

describe('数据库损坏恢复', () => {
  it('非 SQLite 文件：隔离旧库（改名保留）并新建库导入 starter', async () => {
    const dbPath = process.env['GONGKAO_DB_PATH'];
    if (dbPath === undefined) throw new Error('测试数据库路径未设置');
    const garbage = '这不是 SQLite 数据库，只是故意写入的损坏内容';
    writeFileSync(dbPath, garbage, 'utf8');
    closeDb();

    expect(probeDatabaseHealth().healthy).toBe(false);

    const messages: string[] = [];
    const result = await importOrRecoverFromPackDirectory(STARTER_DIR, {
      source: 'bundled',
      onProgress: (progress) => messages.push(progress.message)
    });
    expect(result.imported).toBe(18);
    expect(result.total).toBe(18);
    expect(messages.some((message) => message.includes('已隔离旧数据库'))).toBe(true);

    const corruptFiles = readdirSync(tmpDir).filter((name) =>
      /^gongkao\.db\.corrupt-\d+/.test(name)
    );
    expect(corruptFiles.length).toBeGreaterThanOrEqual(1);
    const corruptName = corruptFiles[0];
    if (corruptName === undefined) throw new Error('未找到隔离文件');
    expect(readFileSync(path.join(tmpDir, corruptName), 'utf8')).toBe(garbage);

    const ctx = getDb();
    expect(countQuestions(ctx)).toBe(18);
    expect(probeDatabaseHealth().healthy).toBe(true);
  });

  it('seedOnly：非空题库不写入任何题，但记录 pack state', async () => {    const ctx = getDb();
    const { shards } = verifyContentPackDirectory(STARTER_DIR);
    const dto = shards[0]?.[0];
    if (dto === undefined) throw new Error('starter 题目为空');
    insertUserQuestion(ctx, dto);
    expect(countQuestions(ctx)).toBe(1);

    // 启动路径：ensureBundledContentPacks 读取内置 starter（在隔离的 mock app 根目录下）
    const mockRoot = path.join(tmpDir, 'mock-app');
    copyDirSync(STARTER_DIR, path.join(mockRoot, '历年试卷', '题库', '.build', '发布包', 'starter'));
    appPathRef.value = mockRoot;

    const ensured = await ensureBundledContentPacks(ctx);
    const starterResult = ensured.find((item) => item.packId === 'starter');
    expect(starterResult).toMatchObject({
      imported: 0,
      skipped: 18,
      total: 18,
      cancelled: false
    });
    expect(countQuestions(ctx)).toBe(1);

    const stateRow = ctx.raw
      .prepare('SELECT value FROM app_kv WHERE key = ?')
      .get('content.pack.starter') as { value: string } | undefined;
    expect(stateRow).toBeDefined();
    const state = JSON.parse(stateRow?.value ?? '{}') as Record<string, unknown>;
    expect(state['version']).toBe('1.0.0');
    expect(state['questionCount']).toBe(18);

    // 直接导入路径同样不写入
    ctx.raw.prepare('DELETE FROM app_kv WHERE key = ?').run('content.pack.starter');
    const direct = await importContentPackFromDirectory(ctx, STARTER_DIR, { source: 'bundled' });
    expect(direct.imported).toBe(0);
    expect(direct.skipped).toBe(18);
    expect(countQuestions(ctx)).toBe(1);
  });
});

describe('试卷 source 唯一冲突', () => {
  it('同 source 已有另一个 id 时复用已有行，不抛 UNIQUE 约束错误', async () => {
    const ctx = getDb();
    const { shards } = verifyContentPackDirectory(STARTER_DIR);
    const all = shards.flat().slice(0, 2);
    if (all.length !== 2) throw new Error('starter 题目不足');
    const packDir = path.join(tmpDir, 'paper-conflict-pack');
    const manifest = writePack(packDir, [all], { packId: 'paper-conflict-pack' });
    manifest.papers = [
      {
        id: 'fenbi-xingce-999999',
        source: '冲突验证卷',
        year: 2026,
        region: '国考',
        examType: '国考',
        variant: '测试',
        difficulty: 3,
        questionCount: all.length,
        chapters: [{ name: '政治理论', questionCount: all.length }],
        pdfFile: null,
        questionIds: all.map((dto) => dto.externalId ?? '')
      }
    ];
    writeFileSync(path.join(packDir, 'manifest.json'), JSON.stringify(manifest, null, 2));

    // 模拟旧版包/源题库已用另一个 db id 入库了同一 source。
    const now = Date.now();
    ctx.raw
      .prepare('INSERT INTO papers (id, source, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('legacy-paper', '冲突验证卷', now, now);

    const result = await importContentPackFromDirectory(ctx, packDir, { source: 'directory' });
    expect(result.failures).toEqual([]);
    expect(result.imported).toBe(2);

    const rows = ctx.raw
      .prepare('SELECT id, source FROM papers WHERE source = ?')
      .all('冲突验证卷') as Array<{ id: string; source: string }>;
    expect(rows).toEqual([{ id: 'legacy-paper', source: '冲突验证卷' }]);
    const linked = ctx.raw
      .prepare('SELECT COUNT(*) AS c FROM paper_questions WHERE paper_id = ?')
      .get('legacy-paper') as { c: number };
    expect(linked.c).toBe(2);
  });
});

describe('恢复完成后文件系统状态', () => {
  it('隔离文件仍存在且新库可读（不删除旧库）', async () => {
    const dbPath = process.env['GONGKAO_DB_PATH'];
    if (dbPath === undefined) throw new Error('测试数据库路径未设置');
    writeFileSync(dbPath, 'broken-db', 'utf8');
    closeDb();

    await importOrRecoverFromPackDirectory(STARTER_DIR, { source: 'bundled' });

    const names = readdirSync(tmpDir);
    expect(names.some((name) => name.startsWith('gongkao.db.corrupt-'))).toBe(true);
    expect(existsSync(dbPath)).toBe(true);
  });
});

describe('F-11 单套试卷失败 savepoint 隔离', () => {
  function makePaper(
    id: string,
    source: string,
    questionIds: string[],
    declaredCount: number
  ): NonNullable<ContentPackManifest['papers']>[number] {
    return {
      id,
      source,
      year: 2026,
      region: '国考',
      examType: '国考',
      variant: '测试',
      difficulty: 3,
      questionCount: declaredCount,
      chapters: [{ name: '常识判断', questionCount: declaredCount }],
      pdfFile: null,
      questionIds
    };
  }

  it('坏卷只回滚自己并记入 failures，好卷照常入库；修好后再导入补齐坏卷', async () => {
    const ctx = getDb();
    const { shards } = verifyContentPackDirectory(STARTER_DIR);
    const all = shards.flat();
    const [d0, d1, d2] = all;
    if (d0 === undefined || d1 === undefined || d2 === undefined) throw new Error('starter 题目不足');
    const ids = [d0.externalId ?? '', d1.externalId ?? '', d2.externalId ?? ''];
    const packDir = path.join(tmpDir, 'savepoint-pack');
    const manifest = writePack(packDir, [all], { packId: 'savepoint-pack' });
    manifest.papers = [
      makePaper('paper-good', '好卷', ids.slice(0, 2), 2),
      // 卷面题量 2，但其中一个 externalId 不存在 → linked=1 != 2 → 该套卷抛错
      makePaper('paper-bad', '坏卷', [ids[2] ?? '', 'missing-external-id'], 2)
    ];
    writeFileSync(path.join(packDir, 'manifest.json'), JSON.stringify(manifest, null, 2));

    const result = await importContentPackFromDirectory(ctx, packDir, { source: 'directory' });
    // 整包不抛错，题目全部入库
    expect(result.imported).toBe(all.length);
    expect(result.imported + result.skipped).toBe(all.length);
    // failures 里恰好一条坏卷记录
    const failures = result.failures ?? [];
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('试卷「坏卷」导入失败');
    // 好卷已入库且关联完整，坏卷没有留下半截行
    const paperRows = ctx.raw
      .prepare('SELECT id, source FROM papers ORDER BY id')
      .all() as Array<{ id: string; source: string }>;
    expect(paperRows).toEqual([{ id: 'paper-good', source: '好卷' }]);
    const badLinked = ctx.raw
      .prepare('SELECT COUNT(*) AS c FROM paper_questions WHERE paper_id = ?')
      .get('paper-bad') as { c: number };
    expect(badLinked.c).toBe(0);
    const goodLinked = ctx.raw
      .prepare('SELECT COUNT(*) AS c FROM paper_questions WHERE paper_id = ?')
      .get('paper-good') as { c: number };
    expect(goodLinked.c).toBe(2);
    // 有失败时不写 pack state，下次还能重试
    const stateRow = ctx.raw
      .prepare('SELECT value FROM app_kv WHERE key = ?')
      .get('content.pack.savepoint-pack') as { value: string } | undefined;
    expect(stateRow).toBeUndefined();

    // 修好坏卷后重导：题目全部跳过，坏卷补齐，仍无失败，state 写入
    manifest.papers = [
      makePaper('paper-good', '好卷', ids.slice(0, 2), 2),
      makePaper('paper-bad', '坏卷', [ids[2] ?? '', ids[0] ?? ''], 2)
    ];
    writeFileSync(path.join(packDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    const second = await importContentPackFromDirectory(ctx, packDir, { source: 'directory' });
    expect(second.imported).toBe(0);
    expect(second.skipped).toBe(all.length);
    expect(second.failures).toEqual([]);
    const afterRows = ctx.raw
      .prepare('SELECT id, source FROM papers ORDER BY id')
      .all() as Array<{ id: string; source: string }>;
    expect(afterRows).toEqual([
      { id: 'paper-bad', source: '坏卷' },
      { id: 'paper-good', source: '好卷' }
    ]);
    const stateAfter = ctx.raw
      .prepare('SELECT value FROM app_kv WHERE key = ?')
      .get('content.pack.savepoint-pack') as { value: string } | undefined;
    expect(stateAfter).toBeDefined();
  });
});
