/**
 * tests/importBatches.test.ts — 导入批次表（可追溯 / 审计）集成测试。
 *
 * 覆盖：
 * - executeImport 创建批次行并回填统计；新题关联 import_batch_id
 * - listImportBatches 返回批次与当前题量
 * - deleteImportBatch 整批撤销（级联清理，题库/笔记/作答均清空）
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));

import { closeDb, getDb } from '@main/db/client';
import { executeImport, listImportBatches, deleteImportBatch } from '@main/services/importer';
import { deleteQuestions } from '@main/services/questionService';
import { saveNote } from '@main/services/notesService';
import type { QuestionImportDto } from '@shared/types';

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-batches-test-'));
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'test.db');
});

afterAll(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  rmSync(tmpDir, { recursive: true, force: true });
});

function dto(i: number): QuestionImportDto {
  return {
    type: 'single_choice',
    stem: `批次测试题${i}`,
    options: { A: '甲', B: '乙' },
    correctAnswer: 'A',
    module: 'quantitative',
    subModule: '数量关系',
    tags: []
  };
}

describe('import_batches 批次可追溯（真实 SQLite）', () => {
  it('executeImport 建批次行 + 回填统计 + 题目关联批次', () => {
    const ctx = getDb();
    const before = ctx.raw.prepare('SELECT COUNT(*) AS c FROM import_batches').get() as { c: number };

    const summary = executeImport(ctx, [dto(1), dto(2), dto(3)], 'skip', null, true, {
      sourceFile: '测试题库.json',
      format: 'json'
    });
    expect(summary.imported).toBe(3);

    // 新一批 +1
    const after = ctx.raw.prepare('SELECT COUNT(*) AS c FROM import_batches').get() as { c: number };
    expect(after.c).toBe(before.c + 1);

    const batches = listImportBatches(ctx, 10);
    const latest = batches[0];
    expect(latest).toBeDefined();
    expect(latest?.sourceFile).toBe('测试题库.json');
    expect(latest?.format).toBe('json');
    expect(latest?.totalRows).toBe(3);
    expect(latest?.imported).toBe(3);
    expect(latest?.finishedAt).not.toBeNull();
    expect(latest?.questionCount).toBe(3); // 三题仍在题库

    // 新题的 import_batch_id 指向该批次
    const linked = ctx.raw
      .prepare('SELECT COUNT(*) AS c FROM questions WHERE import_batch_id = ?')
      .get(latest?.id) as { c: number };
    expect(linked.c).toBe(3);

    // 清理（撤销本批，避免污染后续测试）
    deleteImportBatch(ctx, latest?.id ?? '', deleteQuestions);
  });

  it('deleteImportBatch 整批撤销：题库/笔记/作答级联清理', () => {
    const ctx = getDb();
    executeImport(ctx, [dto(11), dto(12)], 'skip', null, true, {
      sourceFile: '撤销批次.json',
      format: 'json'
    });
    const batches = listImportBatches(ctx, 10);
    const latest = batches[0];
    expect(latest?.questionCount).toBe(2);

    // 给其中一题挂笔记，验证级联
    const linked = ctx.raw
      .prepare('SELECT id FROM questions WHERE import_batch_id = ? LIMIT 1')
      .get(latest?.id) as { id: string } | undefined;
    expect(linked).toBeDefined();
    if (linked !== undefined) {
      saveNote(ctx, {
        targetType: 'question',
        targetId: linked.id,
        title: '批次笔记',
        contentMarkdown: '会被级联清理'
      });
    }

    const deleted = deleteImportBatch(ctx, latest?.id ?? '', deleteQuestions);
    expect(deleted).toBe(2);

    // 题库清空
    const qCount = ctx.raw
      .prepare('SELECT COUNT(*) AS c FROM questions WHERE import_batch_id = ?')
      .get(latest?.id) as { c: number };
    expect(qCount.c).toBe(0);
    // 笔记级联清理
    if (linked !== undefined) {
      const noteCnt = ctx.raw
        .prepare('SELECT COUNT(*) AS n FROM notes WHERE target_id = ?')
        .get(linked.id) as { n: number };
      expect(noteCnt.n).toBe(0);
    }
    // 批次行仍保留作为审计痕迹，但题量为 0
    const after = listImportBatches(ctx, 10).find((b) => b.id === latest?.id);
    expect(after?.questionCount).toBe(0);
  });

  it('overwrite 策略不改变已存在题目的批次归属', () => {
    const ctx = getDb();
    // 先手工入一题（import_batch_id 为 null）
    const existing = executeImport(ctx, [dto(21)], 'skip', null, true, {
      sourceFile: '第一批.json',
      format: 'json'
    });
    expect(existing.imported).toBe(1);
    const firstBatch = listImportBatches(ctx, 10).find((b) => b.sourceFile === '第一批.json');
    const firstId = firstBatch?.id;

    // 同题干再导入（指纹命中 → overwrite）
    executeImport(ctx, [dto(21)], 'overwrite', null, true, {
      sourceFile: '第二批.json',
      format: 'json'
    });
    const row = ctx.raw
      .prepare('SELECT import_batch_id FROM questions WHERE stem = ?')
      .get('批次测试题21') as { import_batch_id: string | null };
    expect(row.import_batch_id).toBe(firstId); // 仍归属第一批，未被覆盖

    // 清理第一、二批
    if (firstId !== undefined) deleteImportBatch(ctx, firstId, deleteQuestions);
  });
  it('单行写标签失败时整行回滚，不留半条题（savepoint）', () => {
    const ctx = getDb();
    ctx.raw.exec(`
      CREATE TRIGGER fail_bad_tag BEFORE INSERT ON question_tags
      WHEN (SELECT name FROM tags WHERE id = NEW.tag_id) = '坏标签'
      BEGIN
        SELECT RAISE(ABORT, 'tag boom');
      END;
    `);
    try {
      const summary = executeImport(
        ctx,
        [{ ...dto(31), stem: '批次测试：坏标签回滚', tags: ['坏标签'] }],
        'skip',
        null,
        true,
        { sourceFile: '坏标签.json', format: 'json' }
      );
      expect(summary.imported).toBe(0);
      expect(summary.failed).toHaveLength(1);
      const question = ctx.raw
        .prepare('SELECT COUNT(*) AS c FROM questions WHERE stem = ?')
        .get('批次测试：坏标签回滚') as { c: number };
      expect(question.c).toBe(0);
      const tag = ctx.raw
        .prepare('SELECT COUNT(*) AS c FROM tags WHERE name = ?')
        .get('坏标签') as { c: number };
      expect(tag.c).toBe(0);
      const batch = listImportBatches(ctx, 10).find((b) => b.sourceFile === '坏标签.json');
      expect(batch?.failedCount).toBe(1);
    } finally {
      ctx.raw.exec('DROP TRIGGER fail_bad_tag');
    }
  });

});
