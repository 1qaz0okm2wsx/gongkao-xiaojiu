/**
 * tests/notesSearch.test.ts — 笔记全文搜索（真实 SQLite，FTS5 trigram + LIKE 回退）。
 *
 * 背景：FTS5 默认 unicode61 分词器把整句中文当成一个词，搜“中心理解”命中不了含它的笔记；
 * 修复后使用 trigram 分词器（≥3 字符子串），<3 字符走 LIKE，旧库 unicode61 表自动迁移。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));

import { closeDb, getDb, openSqlite } from '@main/db/client';
import { queryOne } from '@main/db/sql';
import { listNotes, saveNote } from '@main/services/notesService';

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-notes-'));
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'notes.db');
});

afterAll(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  rmSync(tmpDir, { recursive: true, force: true });
});

function addNote(title: string, content: string): string {
  return saveNote(getDb(), { targetType: 'free', title, contentMarkdown: content });
}

function search(keyword: string): number {
  return listNotes(getDb(), { page: 1, pageSize: 20, filters: { keyword } }).total;
}

describe('笔记全文搜索', () => {
  it('FTS5 trigram 可用，且中文子串可检索（≥3 字走 FTS，2 字走 LIKE）', () => {
    expect(getDb().ftsAvailable).toBe(true);
    addNote('言语笔记', '中心理解题的做法是找主旨句。资料分析要看时间。');
    addNote('英语笔记', 'English words: growth, inflation.');

    expect(search('找主旨')).toBe(1); // 中文子串（旧 unicode61 下为 0）
    expect(search('资料分析')).toBe(1);
    expect(search('心理')).toBe(1); // 2 字：LIKE 回退，仍是子串语义
    expect(search('growth')).toBe(1);
    expect(search('完全不存在的词组')).toBe(0);
    expect(search('GROWTH')).toBe(1); // trigram 不区分大小写
  });

  it('同一道题重复保存笔记只保留一条（无 id 调用也走更新）', () => {
    const targetId = 'dedupe-question-1';
    const first = saveNote(getDb(), {
      targetType: 'question',
      targetId,
      title: '题目笔记',
      contentMarkdown: '第一次笔记'
    });
    const second = saveNote(getDb(), {
      targetType: 'question',
      targetId,
      title: '题目笔记',
      contentMarkdown: '第二次笔记'
    });
    expect(second).toBe(first);
    const res = listNotes(getDb(), {
      page: 1,
      pageSize: 20,
      filters: { targetType: 'question', questionId: targetId }
    });
    expect(res.total).toBe(1);
    expect(res.items[0]?.excerpt).toBe('第二次笔记');
  });

  it('含双引号 / FTS 特殊字符的关键字不报错', () => {
    addNote('特殊符号', '所谓“中心理解”，其实就是找主旨句（注意引号）');
    expect(search('“中心理解”')).toBe(1);
    expect(search('"')).toBeGreaterThanOrEqual(0); // 不抛错即可
    expect(search('C++')).toBeGreaterThanOrEqual(0);
  });

  it('旧库 unicode61 分词的 notes_fts 自动迁移为 trigram，并可检索既有笔记', () => {
    closeDb();
    const legacyPath = path.join(tmpDir, 'legacy.db');
    const legacy = openSqlite(legacyPath);
    legacy.exec(`CREATE VIRTUAL TABLE notes_fts USING fts5(note_id UNINDEXED, title, content, tokenize='unicode61')`);
    legacy.close();
    process.env['GONGKAO_DB_PATH'] = legacyPath;

    const ctx = getDb();
    const row = queryOne<{ sql: string }>(
      ctx.raw,
      `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'notes_fts'`
    );
    expect(row?.sql ?? '').toContain('trigram');

    addNote('迁移后笔记', '中心理解题的做法是找主旨句。');
    expect(search('心理')).toBe(1);
    expect(search('找主旨')).toBe(1);
  });
});
