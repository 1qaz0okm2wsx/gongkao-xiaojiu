/**
 * tests/notesFilter.test.ts — F-15 / F-16：笔记列表按模块、时间（sinceMs/untilMs）筛选，
 * 关键词命中时保留 FTS5 bm25 相关度顺序并正确分页（真实 SQLite）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));

import { closeDb, getDb, type DbContext } from '@main/db/client';
import { listNotes, saveNote } from '@main/services/notesService';
import { reqSchemas } from '@main/ipc/schemas';

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-notes-filter-'));
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'notes.db');
});

afterEach(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  rmSync(tmpDir, { recursive: true, force: true });
});

function insertQuestion(ctx: DbContext, id: string, module: string): void {
  const now = Date.now();
  ctx.raw
    .prepare(
      `INSERT INTO questions (id, type, stem, correct_answer, explanation, module, sub_module,
        difficulty, source, region, fingerprint, created_at, updated_at)
       VALUES (?, 'single_choice', ?, '"A"', '', ?, '', 3, '', '', ?, ?, ?)`
    )
    .run(id, `题干 ${id}`, module, `fp-${id}`, now, now);
}

function setUpdatedAt(ctx: DbContext, noteId: string, at: number): void {
  ctx.raw.prepare('UPDATE notes SET updated_at = ? WHERE id = ?').run(at, noteId);
}

describe('F-15 笔记列表模块 / 时间筛选', () => {
  it('module 只返回挂在对应模块题目上的笔记，自由笔记不命中', () => {
    const ctx = getDb();
    insertQuestion(ctx, 'q-verbal', 'verbal');
    insertQuestion(ctx, 'q-quant', 'quantitative');
    const verbalNote = saveNote(ctx, {
      targetType: 'question',
      targetId: 'q-verbal',
      title: '言语笔记',
      contentMarkdown: '言语内容'
    });
    saveNote(ctx, {
      targetType: 'question',
      targetId: 'q-quant',
      title: '数量笔记',
      contentMarkdown: '数量内容'
    });
    saveNote(ctx, { targetType: 'free', title: '自由笔记', contentMarkdown: '自由内容' });

    const res = listNotes(ctx, { page: 1, pageSize: 20, filters: { module: 'verbal' } });
    expect(res.total).toBe(1);
    expect(res.items.map((n) => n.id)).toEqual([verbalNote]);

    const all = listNotes(ctx, { page: 1, pageSize: 20, filters: {} });
    expect(all.total).toBe(3);
  });

  it('sinceMs / untilMs 按 updated_at 过滤（闭区间），可与模块/关键词叠加', () => {
    const ctx = getDb();
    insertQuestion(ctx, 'q-1', 'verbal');
    insertQuestion(ctx, 'q-2', 'verbal');
    const n1 = saveNote(ctx, {
      targetType: 'question',
      targetId: 'q-1',
      title: '早期笔记',
      contentMarkdown: '中心理解旧内容'
    });
    const n2 = saveNote(ctx, {
      targetType: 'question',
      targetId: 'q-2',
      title: '中期笔记',
      contentMarkdown: '中心理解中内容'
    });
    const n3 = saveNote(ctx, { targetType: 'free', title: '近期笔记', contentMarkdown: '新内容' });
    setUpdatedAt(ctx, n1, 1000);
    setUpdatedAt(ctx, n2, 2000);
    setUpdatedAt(ctx, n3, 3000);

    const since = listNotes(ctx, {
      page: 1,
      pageSize: 20,
      filters: { sinceMs: 2000 }
    });
    expect(since.items.map((n) => n.id).sort()).toEqual([n2, n3].sort());

    const until = listNotes(ctx, {
      page: 1,
      pageSize: 20,
      filters: { untilMs: 2000 }
    });
    expect(until.items.map((n) => n.id).sort()).toEqual([n1, n2].sort());

    const range = listNotes(ctx, {
      page: 1,
      pageSize: 20,
      filters: { sinceMs: 1500, untilMs: 2500 }
    });
    expect(range.items.map((n) => n.id)).toEqual([n2]);

    const combined = listNotes(ctx, {
      page: 1,
      pageSize: 20,
      filters: { module: 'verbal', keyword: '中心理解', sinceMs: 1500, untilMs: 2500 }
    });
    expect(combined.total).toBe(1);
    expect(combined.items[0]?.id).toBe(n2);
  });

  it('reqSchemas notes:list 保留并校验新字段', () => {
    const parsed = reqSchemas['notes:list'].parse({
      page: 1,
      pageSize: 20,
      filters: { module: 'verbal', sinceMs: 1000, untilMs: 5000 }
    }) as { filters: Record<string, unknown> };
    expect(parsed.filters['module']).toBe('verbal');
    expect(parsed.filters['sinceMs']).toBe(1000);
    expect(parsed.filters['untilMs']).toBe(5000);

    expect(() =>
      reqSchemas['notes:list'].parse({
        page: 1,
        pageSize: 20,
        filters: { module: 'not-a-module' }
      })
    ).toThrow();
    expect(() =>
      reqSchemas['notes:list'].parse({
        page: 1,
        pageSize: 20,
        filters: { sinceMs: -1 }
      })
    ).toThrow();
  });
});

describe('F-16 关键词命中保留 FTS 相关度顺序并分页', () => {
  it('短笔记（更相关）排在更新的长笔记之前；分页不丢不重', () => {
    const ctx = getDb();
    const short = saveNote(ctx, {
      targetType: 'free',
      title: '中心理解',
      contentMarkdown: '中心理解'
    });
    const filler = '资料分析数量关系判断推理常识判断申论归纳概括综合分析提出对策应用文写作'.repeat(6);
    const long = saveNote(ctx, {
      targetType: 'free',
      title: '综合长笔记',
      contentMarkdown: `中心理解 ${filler}`
    });
    // 让长笔记更新时间更晚：如果按 updated_at 排序，长笔记会排第一；相关度排序应让短笔记在前
    setUpdatedAt(ctx, short, 1000);
    setUpdatedAt(ctx, long, 5000);

    const page1 = listNotes(ctx, { page: 1, pageSize: 1, filters: { keyword: '中心理解' } });
    expect(page1.total).toBe(2);
    expect(page1.items.map((n) => n.id)).toEqual([short]);

    const page2 = listNotes(ctx, { page: 2, pageSize: 1, filters: { keyword: '中心理解' } });
    expect(page2.total).toBe(2);
    expect(page2.items.map((n) => n.id)).toEqual([long]);

    const page3 = listNotes(ctx, { page: 3, pageSize: 1, filters: { keyword: '中心理解' } });
    expect(page3.total).toBe(2);
    expect(page3.items).toEqual([]);
  });

  it('关键词 + 模块筛选后的 total 与分页基于过滤后的命中集合', () => {
    const ctx = getDb();
    insertQuestion(ctx, 'q-a', 'verbal');
    insertQuestion(ctx, 'q-b', 'verbal');
    insertQuestion(ctx, 'q-c', 'judgment');
    const a = saveNote(ctx, {
      targetType: 'question',
      targetId: 'q-a',
      title: '言语A',
      contentMarkdown: '中心理解 方法A'
    });
    const b = saveNote(ctx, {
      targetType: 'question',
      targetId: 'q-b',
      title: '言语B',
      contentMarkdown: '中心理解 方法B'
    });
    saveNote(ctx, {
      targetType: 'question',
      targetId: 'q-c',
      title: '判断C',
      contentMarkdown: '中心理解 方法C'
    });

    const res = listNotes(ctx, {
      page: 1,
      pageSize: 20,
      filters: { keyword: '中心理解', module: 'verbal' }
    });
    expect(res.total).toBe(2);
    expect(res.items.map((n) => n.id).sort()).toEqual([a, b].sort());
  });
});
