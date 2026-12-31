/**
 * tests/essayFeedbackHistory.test.ts — P2-60：申论草稿自动保存与 AI 反馈历史。
 *
 * - 自动保存（saveDraft）与最新版本内容/评分相同 → 复用原行，不再生成空反馈副本；
 * - 内容变化生成新版本 → 继承上一条 AI 反馈（与界面行为一致），直到重新评估；
 * - 重新评估覆盖前先把「旧反馈 + 同版内容」另存为历史版本，旧反馈仍可在版本列表查看；
 * - 相同反馈重复写入不产生多余版本。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { evaluateEssayMock } = vi.hoisted(() => ({ evaluateEssayMock: vi.fn() }));

vi.mock('electron', () => ({}));
vi.mock('@main/services/aiService', () => ({
  evaluateEssay: evaluateEssayMock
}));

import { closeDb, getDb, type DbContext } from '@main/db/client';
import {
  evaluateDraft,
  getDraft,
  listDraftMetas,
  saveDraft
} from '@main/services/essayService';

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-essay-feedback-'));
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'test.db');
  evaluateEssayMock.mockReset();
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
       VALUES ('essay-q1', 'essay', '申论题干', ?, '解析', 'shenlun_summary', '', 3, '', '', 'fp-essay-q1', ?, ?)`
    )
    .run(JSON.stringify('参考答案'), now, now);
  return 'essay-q1';
}

describe('P2-60 申论草稿 AI 反馈关联与历史', () => {
  it('相同内容自动保存复用原行；内容变化继承反馈；重新评估保留旧反馈版本', async () => {
    const ctx = getDb();
    const qid = insertEssayQuestion(ctx);
    const firstId = saveDraft(ctx, qid, '第一版作答', 65);
    evaluateEssayMock.mockResolvedValueOnce({ ok: true, markdown: '反馈一：结构清晰' });
    await evaluateDraft(ctx, firstId);
    expect(getDraft(ctx, firstId)?.aiFeedback).toBe('反馈一：结构清晰');

    // 1) 相同内容 + 评分再次自动保存：不插入重复行，反馈保留在原行
    const sameId = saveDraft(ctx, qid, '第一版作答', 65);
    expect(sameId).toBe(firstId);
    expect(listDraftMetas(ctx, qid)).toHaveLength(1);

    // 2) 内容变化：生成新版本并继承上一条反馈（界面在重新评估前仍展示旧反馈）
    const secondId = saveDraft(ctx, qid, '第二版作答（补充论点）', 70);
    expect(secondId).not.toBe(firstId);
    expect(getDraft(ctx, secondId)?.aiFeedback).toBe('反馈一：结构清晰');
    const metasAfterEdit = listDraftMetas(ctx, qid);
    expect(metasAfterEdit).toHaveLength(2);
    expect(metasAfterEdit.every((meta) => meta.hasAiFeedback)).toBe(true);

    // 3) 在第二版上重新评估：旧反馈已在第一版版本行上保留（不重复另存），当前行写新反馈
    evaluateEssayMock.mockResolvedValueOnce({ ok: true, markdown: '反馈二：论据可再具体' });
    await evaluateDraft(ctx, secondId);
    expect(getDraft(ctx, secondId)?.aiFeedback).toBe('反馈二：论据可再具体');
    const metasAfterReeval = listDraftMetas(ctx, qid);
    expect(metasAfterReeval).toHaveLength(2);
    const feedbacks = metasAfterReeval
      .map((meta) => getDraft(ctx, meta.id))
      .filter((draft): draft is NonNullable<typeof draft> => draft !== null)
      .map((draft) => draft.aiFeedback);
    // 旧反馈「反馈一」仍可从第一版读回，新反馈「反馈二」在第二版；不丢失也不重复
    expect(feedbacks).toContain('反馈一：结构清晰');
    expect(feedbacks).toContain('反馈二：论据可再具体');
    expect(feedbacks.filter((text) => text === '反馈一：结构清晰')).toHaveLength(1);

    // 4) 相同反馈重复评估：不产生多余历史版本
    evaluateEssayMock.mockResolvedValueOnce({ ok: true, markdown: '反馈二：论据可再具体' });
    await evaluateDraft(ctx, secondId);
    expect(listDraftMetas(ctx, qid)).toHaveLength(2);
  });

  it('同一版本行重新评估产生新反馈时另存旧反馈为历史版本', async () => {
    const ctx = getDb();
    const qid = insertEssayQuestion(ctx);
    const id = saveDraft(ctx, qid, '同一版作答', undefined);
    evaluateEssayMock.mockResolvedValueOnce({ ok: true, markdown: '第一次反馈' });
    await evaluateDraft(ctx, id);
    // 同一行（没有自动保存新版本）重新评估：旧反馈另存为新行，当前行写入新反馈
    evaluateEssayMock.mockResolvedValueOnce({ ok: true, markdown: '第二次反馈' });
    await evaluateDraft(ctx, id);
    expect(getDraft(ctx, id)?.aiFeedback).toBe('第二次反馈');
    const metas = listDraftMetas(ctx, qid);
    expect(metas).toHaveLength(2);
    const allFeedback = metas
      .map((meta) => getDraft(ctx, meta.id)?.aiFeedback)
      .filter((value): value is string => typeof value === 'string')
      .sort();
    expect(allFeedback).toEqual(['第一次反馈', '第二次反馈'].sort());
  });

  it('评估失败不改动草稿行上的既有反馈', async () => {
    const ctx = getDb();
    const qid = insertEssayQuestion(ctx);
    const id = saveDraft(ctx, qid, '作答内容', undefined);
    evaluateEssayMock.mockResolvedValueOnce({ ok: true, markdown: '原反馈' });
    await evaluateDraft(ctx, id);
    evaluateEssayMock.mockResolvedValueOnce({ ok: false, error: 'AI 暂不可用' });
    const failed = await evaluateDraft(ctx, id);
    expect(failed.ok).toBe(false);
    expect(getDraft(ctx, id)?.aiFeedback).toBe('原反馈');
    expect(listDraftMetas(ctx, qid)).toHaveLength(1);
  });
});
