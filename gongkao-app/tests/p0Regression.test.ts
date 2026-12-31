/**
 * tests/p0Regression.test.ts — 2026-12-30 第一批 P0 修复的回归测试（真实 SQLite）。
 *
 * P0-3 mergeDuplicates 合并删题不写墓碑 → 重导入复活；以及被删题的错题本逐题覆盖丢失。
 * P0-5 wrong_book_overrides 恢复时内容包题不在 questions/manual.json → 外键违例 → 整库回滚。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SaveQuestionReq } from '@main/ipc/contract';
import type { QuestionImportDto } from '@shared/types';

vi.mock('electron', () => ({}));

import { closeDb, getDb } from '@main/db/client';
import { mergeDuplicates, saveQuestion } from '@main/services/questionService';
import { executeImport } from '@main/services/importer';
import { computeFingerprint } from '@main/services/fingerprint';
import { readDeletedQuestionKeys } from '@main/services/deletedQuestionsService';
import { setWrongBookOverride } from '@main/services/wrongBookService';
import {
  exportAllUserData,
  importAllUserData,
  verifyUserDataExport
} from '@main/services/userDataService';

let tmpDir = '';
let dbPath = '';
let personalDir = '';

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-p0-regression-'));
  dbPath = path.join(tmpDir, 'cache.db');
  personalDir = path.join(tmpDir, 'personal');
  process.env['GONGKAO_DB_PATH'] = dbPath;
  process.env['GONGKAO_PERSONAL_DATA_DIR'] = personalDir;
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
    explanation: '解析略',
    module: 'quantitative',
    subModule: '数量关系',
    difficulty: 3,
    source: 'P0回归测试',
    year: 2025,
    cognitiveLevel: 'understand',
    material: null,
    groupId: null,
    tags: []
  };
}

function mustSave(res: { id: string } | 'duplicate'): string {
  if (res === 'duplicate') throw new Error('测试数据意外命中查重');
  return res.id;
}

function dto(stem: string, externalId?: string): QuestionImportDto {
  return {
    type: 'single_choice',
    stem,
    options: { A: '甲', B: '乙', C: '丙', D: '丁' },
    correctAnswer: ['A'],
    explanation: '解析略',
    module: 'quantitative',
    subModule: '数量关系',
    difficulty: 3,
    source: 'P0回归测试',
    year: 2025,
    ...(externalId === undefined ? {} : { externalId })
  };
}

function count(sql: string, ...params: unknown[]): number {
  const row = getDb().raw.prepare(sql).get(...params) as { c: number } | undefined;
  return row?.c ?? 0;
}

describe('P0-3 mergeDuplicates 删题写软墓碑', () => {
  it('被合并删除的题写墓碑，重新导入不会复活', () => {
    const ctx = getDb();
    const keep = mustSave(saveQuestion(ctx, choiceReq('P0-3 合并保留题')));
    const remove = mustSave(saveQuestion(ctx, choiceReq('P0-3 被合并删除题')));
    const removeFp = computeFingerprint('P0-3 被合并删除题');

    mergeDuplicates(ctx, keep, [remove]);

    expect(count('SELECT COUNT(*) AS c FROM questions WHERE id = ?', remove)).toBe(0);
    expect(readDeletedQuestionKeys(ctx).has(`fp:${removeFp}`)).toBe(true);

    // 以同样的题干重新导入（例如重新导入内容包 / 重新解析源卷）：必须被墓碑拦住
    const summary = executeImport(ctx, [dto('P0-3 被合并删除题')], 'skip', null, true, {
      sourceFile: 'p0-3:reimport',
      format: 'json'
    });
    expect(summary.imported).toBe(0);
    expect(summary.skipped).toBe(1);
    expect(count('SELECT COUNT(*) AS c FROM questions WHERE stem = ?', 'P0-3 被合并删除题')).toBe(0);
  });

  it('被删题上的错题本逐题覆盖（kept）迁到保留题，不随级联删除丢失', () => {
    const ctx = getDb();
    const keep = mustSave(saveQuestion(ctx, choiceReq('P0-3 覆盖保留题')));
    const remove = mustSave(saveQuestion(ctx, choiceReq('P0-3 覆盖被删题')));
    setWrongBookOverride(ctx, remove, 'kept');

    mergeDuplicates(ctx, keep, [remove]);

    const row = ctx.raw
      .prepare('SELECT state FROM wrong_book_overrides WHERE question_id = ?')
      .get(keep) as { state: string } | undefined;
    expect(row?.state).toBe('kept');
    expect(
      ctx.raw.prepare('SELECT state FROM wrong_book_overrides WHERE question_id = ?').get(remove)
    ).toBeUndefined();
  });
});

describe('P0-5 wrong_book_overrides 恢复不因悬空引用整体回滚', () => {
  it('内容包题不在 manual.json 且无其它引用时，恢复跳过该覆盖而不是整库回滚', () => {
    // 本用例要断言「整库恢复后的精确计数」，所以用独立的数据库与个人数据目录（不受上文用例数据影响）。
    closeDb();
    const p5Dir = path.join(tmpDir, 'p0-5');
    dbPath = path.join(p5Dir, 'cache.db');
    personalDir = path.join(p5Dir, 'personal');
    mkdirSync(p5Dir, { recursive: true });
    process.env['GONGKAO_DB_PATH'] = dbPath;
    process.env['GONGKAO_PERSONAL_DATA_DIR'] = personalDir;
    const ctx = getDb();
    const summary = executeImport(ctx, [dto('P0-5 内容包题', 'cp-9001')], 'skip', null, true, {
      sourceFile: 'content-pack:p0-5-test',
      format: 'json'
    });
    expect(summary.imported).toBe(1);
    const q = ctx.raw.prepare("SELECT id FROM questions WHERE external_id = 'cp-9001'").get() as {
      id: string;
    };
    setWrongBookOverride(ctx, q.id, 'kept');

    const exported = exportAllUserData(ctx, { allowEmpty: true });
    expect(exported.counts['wrongOverrides']).toBe(1);
    // 导出确实把这道内容包题排除在 questions/manual.json 之外（P0-5 的触发前提）
    const manual = JSON.parse(
      readFileSync(path.join(personalDir, 'user-data', 'questions', 'manual.json'), 'utf8')
    ) as { questions: Array<{ id: string }> };
    expect(manual.questions.some((item) => item.id === q.id)).toBe(false);
    expect(verifyUserDataExport().ok).toBe(true);

    closeDb();
    rmSync(dbPath, { force: true });
    const fresh = getDb();
    // 旧实现这里会抛 FOREIGN KEY constraint failed，且整个事务回滚
    expect(() => importAllUserData(fresh)).not.toThrow();
    // 悬空覆盖被跳过（不触发外键违例），其余导入照常完成
    expect(count('SELECT COUNT(*) AS c FROM wrong_book_overrides')).toBe(0);
    expect(count("SELECT COUNT(*) AS c FROM questions WHERE external_id = 'cp-9001'")).toBe(0);
  });
});
