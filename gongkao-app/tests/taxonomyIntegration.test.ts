/**
 * tests/taxonomyIntegration.test.ts — 考点命名对齐的端到端集成测试（真实 SQLite）。
 *
 * 验证链路：题库写入不规范的知识点名 → 扫描给出建议 → 应用对齐 → 
 * 1) subModule 被改写；2) 题干/答案/作答记录不受影响；3) 考点目录聚合随之合并。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SaveQuestionReq } from '@main/ipc/contract';

vi.mock('electron', () => ({}));

import { closeDb, getDb } from '@main/db/client';
import { deleteQuestions, saveQuestion } from '@main/services/questionService';
import { saveAnswer, startSession } from '@main/services/sessionService';
import { subModuleCatalog } from '@main/services/analytics';
import { applyAlignments, scanBankAlignments } from '@main/services/taxonomyService';

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-tax-'));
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

function req(stem: string, subModule: string, module: SaveQuestionReq['module'] = 'verbal'): SaveQuestionReq {
  return {
    id: undefined,
    type: 'single_choice',
    stem,
    options: { A: '甲', B: '乙', C: '丙', D: '丁' },
    correctAnswer: ['A'],
    explanation: '解析略',
    module,
    subModule,
    difficulty: 3,
    source: '命名对齐测试',
    year: 2025,
    cognitiveLevel: 'understand',
    material: null,
    groupId: null,
    tags: []
  };
}

describe('考点命名对齐端到端（真实 SQLite）', () => {
  it('扫描题库给出建议；应用后 subModule 改写且不影响作答记录', () => {
    const ctx = getDb();
    // 三种不规范命名（都指向「逻辑填空」这一标准考点）+ 一种规范命名
    const qa = mustSave(saveQuestion(ctx, req('命名对齐题A', '逻辑填空专项')));
    const qb = mustSave(saveQuestion(ctx, req('命名对齐题B', '逻辑填空（实词）')));
    const qc = mustSave(saveQuestion(ctx, req('命名对齐题C', '逻辑填空')));
    const qd = mustSave(saveQuestion(ctx, req('命名对齐题D', '片段阅读')));

    // 给 A 制造一条作答记录，用于验证对齐不影响统计
    const s = startSession(ctx, { mode: 'sequential', title: '对齐测试卷', questionIds: [qa] });
    saveAnswer(ctx, {
      sessionId: s.sessionId,
      questionId: qa,
      userAnswer: 'A',
      timeSpentSeconds: 10,
      markedUncertain: false,
      markedFavorite: false
    });

    // 1) 扫描：三种变体都应被建议对齐
    const suggestions = scanBankAlignments(ctx);
    const byName = new Map(suggestions.map((x) => [x.current, x] as const));
    expect(byName.get('逻辑填空专项')?.suggestedPath).not.toBeNull();
    expect(byName.get('逻辑填空（实词）')?.suggestedPath).not.toBeNull();
    expect(byName.get('逻辑填空')?.reason).toBe('exact');
    expect(byName.get('片段阅读')?.suggestedPath).not.toBeNull();

    // 2) 应用：把两种变体改写为「逻辑填空」
    const updated = applyAlignments(ctx, [
      { from: '逻辑填空专项', to: '逻辑填空', module: 'verbal' },
      { from: '逻辑填空（实词）', to: '逻辑填空', module: 'verbal' }
    ]);
    expect(updated).toBe(2);

    // 3) 验证：subModule 已改写，题干与作答记录不受影响
    const rows = ctx.raw
      .prepare('SELECT id, sub_module, stem FROM questions WHERE id IN (?,?,?,?)')
      .all(qa, qb, qc, qd) as Array<{ id: string; sub_module: string; stem: string }>;
    const subById = new Map(rows.map((r) => [r.id, r.sub_module] as const));
    expect(subById.get(qa)).toBe('逻辑填空');
    expect(subById.get(qb)).toBe('逻辑填空');
    expect(subById.get(qc)).toBe('逻辑填空');
    expect(subById.get(qd)).toBe('片段阅读'); // 未选中的不受影响

    // 作答记录仍在（对齐只改命名）
    const rec = ctx.raw
      .prepare('SELECT COUNT(*) AS c FROM answer_records WHERE question_id = ?')
      .get(qa) as { c: number };
    expect(rec.c).toBe(1);

    // 4) 考点目录聚合：三道原本分散的命名现在合并为一行，且进度正确
    const catalog = subModuleCatalog(ctx);
    const verbalRows = catalog.filter((r) => r.module === 'verbal');
    const logicRow = verbalRows.find((r) => r.subModule === '逻辑填空');
    expect(logicRow).toBeDefined();
    // 三道题都在「逻辑填空」下（qa 已作答 1 题）
    expect(logicRow?.total).toBe(3);
    expect(logicRow?.answered).toBe(1);
    // 不应再有「逻辑填空专项」这类残留行
    expect(verbalRows.some((r) => r.subModule === '逻辑填空专项')).toBe(false);

    deleteQuestionsAll(ctx, [qa, qb, qc, qd]);
  });

  it('跨模块不会误改（同名的命名在不同模块下互不影响）', () => {
    const ctx = getDb();
    const v = mustSave(saveQuestion(ctx, req('跨模块题V', '同名考点', 'verbal')));
    const j = mustSave(saveQuestion(ctx, req('跨模块题J', '同名考点', 'judgment')));

    // 只改 verbal 的
    const n = applyAlignments(ctx, [{ from: '同名考点', to: '目标命名', module: 'verbal' }]);
    expect(n).toBe(1);

    const rows = ctx.raw
      .prepare('SELECT module, sub_module FROM questions WHERE id IN (?,?)')
      .all(v, j) as Array<{ module: string; sub_module: string }>;
    const map = new Map(rows.map((r) => [r.module, r.sub_module] as const));
    expect(map.get('verbal')).toBe('目标命名');
    expect(map.get('judgment')).toBe('同名考点'); // 未被误改

    deleteQuestionsAll(ctx, [v, j]);
  });

  it('空改名/相同改名被安全跳过', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, req('安全跳过题', '原命名')));
    const n = applyAlignments(ctx, [
      { from: '', to: 'x', module: 'verbal' },
      { from: '原命名', to: '', module: 'verbal' },
      { from: '原命名', to: '原命名', module: 'verbal' }
    ]);
    expect(n).toBe(0);
    deleteQuestionsAll(ctx, [q]);
  });
});

/** 测试内清理：删除测试题目（走 questionService 的级联清洗） */
function deleteQuestionsAll(ctx: ReturnType<typeof getDb>, ids: string[]): void {
  deleteQuestions(ctx, ids);
}
