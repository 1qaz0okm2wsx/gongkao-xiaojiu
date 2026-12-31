/**
 * tests/essayDraftLimit.test.ts — F19-3（草稿版本上限）与 F-3（notes.contentJson 空串清空为 NULL）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));

import { closeDb, getDb, type DbContext } from '@main/db/client';
import { listDraftMetas, saveDraft } from '@main/services/essayService';
import { getNote, saveNote } from '@main/services/notesService';
import { ESSAY_DRAFT_LIST_LIMIT, ESSAY_DRAFT_VERSION_LIMIT } from '@shared/constants';

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-essay-limit-'));
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'test.db');
});

afterEach(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  rmSync(tmpDir, { recursive: true, force: true });
});

function insertEssayQuestion(ctx: DbContext): string {
  const now = Date.now();
  ctx.raw
    .prepare(
      `INSERT INTO questions (id, type, stem, correct_answer, explanation, module, sub_module,
        difficulty, source, region, fingerprint, created_at, updated_at)
       VALUES ('essay-q1', 'essay', '申论题干', '参考答案', '解析', 'shenlun_summary', '', 3, '', '', 'fp-essay-q1', ?, ?)`
    )
    .run(now, now);
  return 'essay-q1';
}

describe('F19-3 申论草稿版本上限', () => {
  it('saveDraft 超过上限后只保留最新 N 个版本，最旧的被删除', () => {
    const ctx = getDb();
    const qid = insertEssayQuestion(ctx);
    const savedIds: string[] = [];
    for (let i = 0; i < ESSAY_DRAFT_VERSION_LIMIT + 5; i += 1) {
      savedIds.push(saveDraft(ctx, qid, `第 ${i} 版内容`, i % 2 === 0 ? 70 : undefined));
      // 保证 createdAt 严格递增（同一毫秒内 rowid 仍有序，但显式错开更贴近真实）
      ctx.raw
        .prepare('UPDATE essay_drafts SET created_at = ? WHERE id = ?')
        .run(1000 + i, savedIds[savedIds.length - 1]);
    }
    const metas = listDraftMetas(ctx, qid);
    expect(metas).toHaveLength(ESSAY_DRAFT_VERSION_LIMIT);
    const ids = new Set(metas.map((m) => m.id));
    // 最新的 50 个保留，最旧的 5 个被删
    for (let i = 5; i < savedIds.length; i += 1) {
      expect(ids.has(savedIds[i] ?? '')).toBe(true);
    }
    for (let i = 0; i < 5; i += 1) {
      expect(ids.has(savedIds[i] ?? '')).toBe(false);
    }
    // 按 createdAt 倒序
    expect(metas[0]?.contentLength).toBe('第 54 版内容'.length);
    expect(metas[metas.length - 1]?.contentLength).toBe('第 5 版内容'.length);
    // 自评分数随对应版本保留
    expect(metas[0]?.selfAssessmentScore).toBe(70); // 54 偶数
    expect(metas[1]?.selfAssessmentScore).toBeNull(); // 53 奇数
    const count = ctx.raw.prepare('SELECT COUNT(*) AS c FROM essay_drafts WHERE question_id = ?').get(qid) as {
      c: number;
    };
    expect(count.c).toBe(ESSAY_DRAFT_VERSION_LIMIT);
  });

  it('listDraftMetas 返回条数不超过列表上限常量', () => {
    expect(ESSAY_DRAFT_LIST_LIMIT).toBeGreaterThanOrEqual(ESSAY_DRAFT_VERSION_LIMIT);
    const ctx = getDb();
    const qid = insertEssayQuestion(ctx);
    saveDraft(ctx, qid, '内容', undefined);
    expect(listDraftMetas(ctx, qid)).toHaveLength(1);
    expect(listDraftMetas(ctx, qid)[0]?.contentLength).toBe(2);
  });
});

describe('F-3 notes.contentJson 保存与清空', () => {
  it('富文本 JSON 持久化并可读回；传空串表示清空为 NULL', () => {
    const ctx = getDb();
    const doc = JSON.stringify({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: '加粗内容', marks: [{ type: 'bold' }] }] }]
    });
    const id = saveNote(ctx, {
      targetType: 'free',
      title: '富文本笔记',
      contentMarkdown: '**加粗内容**',
      contentJson: doc
    });
    expect(getNote(ctx, id)?.contentJson).toBe(doc);

    // 更新为 Markdown 模式：空串 → 存 NULL
    saveNote(ctx, {
      id,
      targetType: 'free',
      title: '富文本笔记',
      contentMarkdown: '**加粗内容**',
      contentJson: ''
    });
    expect(getNote(ctx, id)?.contentJson).toBeNull();

    // 换回富文本
    saveNote(ctx, {
      id,
      targetType: 'free',
      title: '富文本笔记',
      contentMarkdown: '**加粗内容**',
      contentJson: doc
    });
    expect(getNote(ctx, id)?.contentJson).toBe(doc);
  });
});
