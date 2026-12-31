/**
 * tests/materialHighlights.test.ts — 材料高亮的题组归一化（真实 SQLite）。
 *
 * 修复前的两个真实缺陷（旧实现按 questionId 存高亮，而材料是题组共享的）：
 *  1) 题组第 1 题划的高亮，切到第 2 题看不见；
 *  2) 删掉组内一题会连带删掉高亮，同组其他题的材料标注全丢。
 * 本测试锁定修复后的语义。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SaveQuestionReq } from '@main/ipc/contract';

vi.mock('electron', () => ({}));

import { closeDb, getDb } from '@main/db/client';
import { deleteQuestions, saveQuestion } from '@main/services/questionService';
import { getHighlights, saveHighlights } from '@main/services/essayService';

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-hl-'));
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'test.db');
});

afterAll(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  rmSync(tmpDir, { recursive: true, force: true });
});

function mustSave(res: { id: string } | 'duplicate'): string {
  if (res === 'duplicate') throw new Error('测试数据意外命中查重');
  return res.id;
}

function req(stem: string, groupId: string | null, material: string | null = null): SaveQuestionReq {
  return {
    id: undefined,
    type: 'essay',
    stem,
    options: null,
    correctAnswer: '参考答案',
    explanation: '',
    module: 'shenlun_essay',
    subModule: '文章写作',
    difficulty: 3,
    source: '高亮测试',
    year: 2025,
    cognitiveLevel: null,
    material,
    groupId,
    tags: []
  };
}

describe('材料高亮的题组归一化（真实 SQLite）', () => {
  it('题组内任一题写入的高亮，同组其他题都能读到', () => {
    const ctx = getDb();
    const gid = 'mat-group-1';
    const q1 = mustSave(saveQuestion(ctx, req('题组高亮题1', gid, '共享材料')));
    const q2 = mustSave(saveQuestion(ctx, req('题组高亮题2', gid, '共享材料')));

    // 在第 1 题上划两段高亮
    const ranges = [
      { paragraphIndex: 0, start: 0, end: 5 },
      { paragraphIndex: 1, start: 3, end: 9 }
    ];
    saveHighlights(ctx, q1, ranges);

    // 第 2 题（同组）应读到完全相同的高亮——修复前这里是空数组
    expect(getHighlights(ctx, q2)).toEqual(ranges);
    expect(getHighlights(ctx, q1)).toEqual(ranges);
  });

  it('无题组的题各自独立，互不串数据', () => {
    const ctx = getDb();
    const a = mustSave(saveQuestion(ctx, req('独立高亮题A', null, '材料A')));
    const b = mustSave(saveQuestion(ctx, req('独立高亮题B', null, '材料B')));

    saveHighlights(ctx, a, [{ paragraphIndex: 0, start: 0, end: 3 }]);
    expect(getHighlights(ctx, a)).toHaveLength(1);
    expect(getHighlights(ctx, b)).toEqual([]); // 互不影响
  });

  it('删组内一题：高亮保留（同组其他题仍可读）', () => {
    const ctx = getDb();
    const gid = 'mat-group-2';
    const q1 = mustSave(saveQuestion(ctx, req('删除测试题组题1', gid, '材料')));
    const q2 = mustSave(saveQuestion(ctx, req('删除测试题组题2', gid, '材料')));
    const ranges = [{ paragraphIndex: 0, start: 1, end: 4 }];
    saveHighlights(ctx, q1, ranges);

    deleteQuestions(ctx, [q1]);

    // 组内还有 q2 → 高亮必须保留（修复前会随 q1 一起被删掉）
    expect(getHighlights(ctx, q2)).toEqual(ranges);
  });

  it('删组内最后一题：高亮被清理（不留垃圾键）', () => {
    const ctx = getDb();
    const countKeys = (): number => {
      const r = ctx.raw
        .prepare(`SELECT COUNT(*) AS c FROM app_kv WHERE key LIKE 'essay:highlights:%'`)
        .get() as { c: number };
      return r.c;
    };

    const before = countKeys();
    const gid = 'mat-group-3';
    const q1 = mustSave(saveQuestion(ctx, req('最后一题组题1', gid, '材料')));
    const q2 = mustSave(saveQuestion(ctx, req('最后一题组题2', gid, '材料')));
    saveHighlights(ctx, q1, [{ paragraphIndex: 0, start: 0, end: 2 }]);
    expect(countKeys()).toBe(before + 1);

    deleteQuestions(ctx, [q1, q2]);

    // 组内无剩余题 → group 键应被清掉，回到基线
    expect(countKeys()).toBe(before);
  });

  it('删无题组的题：自己的高亮键被清理', () => {
    const ctx = getDb();
    const countKeys = (): number => {
      const r = ctx.raw
        .prepare(`SELECT COUNT(*) AS c FROM app_kv WHERE key LIKE 'essay:highlights:%'`)
        .get() as { c: number };
      return r.c;
    };

    const before = countKeys();
    const q = mustSave(saveQuestion(ctx, req('独立删除题', null, '材料')));
    saveHighlights(ctx, q, [{ paragraphIndex: 0, start: 0, end: 2 }]);
    // 新增一个键
    expect(countKeys()).toBe(before + 1);

    deleteQuestions(ctx, [q]);

    // 该题的高亮键被清理（回到基线；其它用例残留的键与本用例无关）
    expect(countKeys()).toBe(before);
  });
});

describe('材料高亮：旧键兼容与迁移（真实 SQLite）', () => {
  it('题组题存在旧的按 questionId 高亮时，读取只读回退；下一次写入时迁移到 group 键', () => {
    const ctx = getDb();
    const gid = 'mat-group-legacy';
    const q = mustSave(saveQuestion(ctx, req('旧键高亮迁移题', gid, '共享材料')));
    const legacyKey = `essay:highlights:${q}`;
    const groupKey = `essay:highlights:group:${gid}`;
    const ranges = [{ paragraphIndex: 0, start: 1, end: 4 }];
    ctx.raw
      .prepare('INSERT INTO app_kv (key, value, updated_at) VALUES (?, ?, ?)')
      .run(legacyKey, JSON.stringify({ highlights: ranges }), Date.now());

    // P2-61：getHighlights 是纯 getter —— 读旧键返回内容，但不写库/不删旧键
    expect(getHighlights(ctx, q)).toEqual(ranges);
    const legacyLeft = ctx.raw
      .prepare('SELECT COUNT(*) AS c FROM app_kv WHERE key = ?')
      .get(legacyKey) as { c: number };
    expect(legacyLeft.c).toBe(1);
    const beforeWrite = ctx.raw
      .prepare('SELECT COUNT(*) AS c FROM app_kv WHERE key = ?')
      .get(groupKey) as { c: number };
    expect(beforeWrite.c).toBe(0);

    // 下一次保存高亮时迁移到 group 键并清理旧键
    saveHighlights(ctx, q, ranges);
    const legacyAfter = ctx.raw
      .prepare('SELECT COUNT(*) AS c FROM app_kv WHERE key = ?')
      .get(legacyKey) as { c: number };
    expect(legacyAfter.c).toBe(0);
    const migrated = ctx.raw
      .prepare('SELECT value FROM app_kv WHERE key = ?')
      .get(groupKey) as { value: string } | undefined;
    expect(migrated).toBeDefined();
    expect(getHighlights(ctx, q)).toEqual(ranges);

    deleteQuestions(ctx, [q]);
    expect(
      (ctx.raw.prepare('SELECT COUNT(*) AS c FROM app_kv WHERE key = ?').get(groupKey) as { c: number }).c
    ).toBe(0);
  });

  it('P2-61：材料内容变化后旧高亮偏移失效（返回空，不再错位显示）', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, req('材料变化高亮题', null, '原始材料内容')));
    saveHighlights(ctx, q, [{ paragraphIndex: 0, start: 0, end: 4 }]);
    expect(getHighlights(ctx, q)).toHaveLength(1);

    // 模拟材料被编辑（题目更新）
    ctx.raw.prepare('UPDATE questions SET material = ? WHERE id = ?').run('修改后的另一份材料', q);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(getHighlights(ctx, q)).toEqual([]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
