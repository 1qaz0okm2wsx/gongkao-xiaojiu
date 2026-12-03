/**
 * tests/userDataSharding.test.ts — 顶层集合超过阈值自动分片 + 旧格式兼容。
 */
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SaveQuestionReq } from '@main/ipc/contract';

vi.mock('electron', () => ({}));

import { closeDb, getDb } from '@main/db/client';
import { saveQuestion } from '@main/services/questionService';
import {
  exportAllUserData,
  importAllUserData,
  verifyUserDataCounts,
  verifyUserDataExport
} from '@main/services/userDataService';

let tmpDir = '';
let dbPath = '';

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-userdata-sharding-'));
  dbPath = path.join(tmpDir, 'cache.db');
  process.env['GONGKAO_DB_PATH'] = dbPath;
  process.env['GONGKAO_PERSONAL_DATA_DIR'] = path.join(tmpDir, 'personal');
});

afterAll(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  delete process.env['GONGKAO_PERSONAL_DATA_DIR'];
  rmSync(tmpDir, { recursive: true, force: true });
});

function choiceReq(stem: string): SaveQuestionReq {
  return {
    id: undefined,
    stem,
    type: 'single_choice',
    options: { A: '甲', B: '乙', C: '丙', D: '丁' },
    correctAnswer: ['A'],
    explanation: '解析',
    module: 'quantitative',
    subModule: '数量关系',
    difficulty: 3,
    source: '分片测试',
    year: 2026,
    cognitiveLevel: 'understand',
    material: null,
    groupId: null,
    tags: []
  };
}

describe('user-data 顶层集合分片', () => {
  it('超过 2000 条 flags 时写 flags/part-*.json，且能重建', () => {
    const ctx = getDb();
    const ids: string[] = [];
    for (let index = 0; index < 2001; index += 1) {
      const saved = saveQuestion(ctx, choiceReq(`分片测试题 ${index}`));
      if (saved === 'duplicate') throw new Error('测试题意外重复');
      ids.push(saved.id);
    }
    for (const id of ids) {
      ctx.raw
        .prepare(
          `INSERT INTO question_latest_flags
            (question_id, marked_favorite, marked_uncertain, favorite_at, uncertain_at, updated_at)
           VALUES (?, 1, 0, ?, NULL, ?)`
        )
        .run(id, Date.now(), Date.now());
    }

    const root = path.join(tmpDir, 'personal', 'user-data');
    const report = exportAllUserData(ctx);
    expect(report.counts.flags).toBe(2001);
    expect(existsSync(path.join(root, 'flags.json'))).toBe(false);
    expect(existsSync(path.join(root, 'flags'))).toBe(true);
    const parts = readdirSync(path.join(root, 'flags')).filter((name) => /^part-\d+\.json$/.test(name));
    expect(parts.length).toBeGreaterThan(1);
    expect(verifyUserDataExport().ok).toBe(true);
    expect(verifyUserDataCounts(ctx).ok).toBe(true);

    closeDb();
    rmSync(dbPath, { force: true });
    const rebuilt = getDb();
    importAllUserData(rebuilt, root);
    const count = rebuilt.raw
      .prepare('SELECT COUNT(*) AS c FROM question_latest_flags')
      .get() as { c: number };
    expect(count.c).toBe(2001);
  });
});