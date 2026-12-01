/**
 * tests/dedupeScan.test.ts — 全库查重必须按「归一化题干」发现重复，
 * 不能按带唯一索引的 fingerprint 分组（那样永远为空）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));

import { closeDb, getDb } from '@main/db/client';
import { scanDuplicates } from '@main/services/importer';

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-dedupe-'));
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'test.db');
});

afterAll(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  rmSync(tmpDir, { recursive: true, force: true });
});

function insertQuestion(
  id: string,
  fingerprint: string,
  stem: string,
  externalId: string | null
): void {
  const ctx = getDb();
  const now = Date.now();
  ctx.raw
    .prepare(
      `INSERT INTO questions
       (id, type, stem, options, correct_answer, explanation, module, sub_module, difficulty,
        source, year, external_id, region, has_images, image_count, cognitive_level, material,
        group_id, fingerprint, created_at, updated_at)
       VALUES (?, 'single_choice', ?, ?, ?, '', 'verbal', '', 3, '', NULL, ?, '', 0, 0, NULL, NULL, NULL, ?, ?, ?)`
    )
    .run(
      id,
      stem,
      JSON.stringify({ A: '甲', B: '乙' }),
      JSON.stringify(['A']),
      externalId,
      fingerprint,
      now,
      now
    );
}

describe('全库查重', () => {
  it('同一归一连题干、不同 fingerprint 的两题会被发现', () => {
    const ctx = getDb();
    // 模拟内容包同题干不同 fingerprintKey 的真实数据形态
    insertQuestion('dup-1', 'fingerprint-a', '1. 能够从上述资料中推出的是：', '900001');
    insertQuestion('dup-2', 'fingerprint-b', '能够从上述资料中推出的是：', '900002');
    insertQuestion('unique-1', 'fingerprint-c', '另一道完全不同的题', null);

    const groups = scanDuplicates(ctx);
    const target = groups.find(
      (group) => group.questionIds.includes('dup-1') && group.questionIds.includes('dup-2')
    );
    expect(target).toBeDefined();
    expect(target?.questionIds).toHaveLength(2);
    expect(groups.some((group) => group.questionIds.includes('unique-1'))).toBe(false);
  });
});
