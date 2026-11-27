/**
 * tests/p0Fixes.test.ts — 本轮 P0 修复的集成测试（真实 SQLite）。
 *
 * P0-2 deleteQuestions 性能悬崖：不含被删题的会话不得被重算覆写；含死题的会话正确重算。
 * P0-1 导入 overwrite 标签语义：preserveUserTags=true 合并 / false 替换。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SaveQuestionReq } from '@main/ipc/contract';

vi.mock('electron', () => ({}));

import { closeDb, getDb } from '@main/db/client';
import { deleteQuestions, saveQuestion } from '@main/services/questionService';
import { saveAnswer, startSession } from '@main/services/sessionService';
import { executeImport } from '@main/services/importer';
import { kvSetReqSchema, kvGetReqSchema } from '@main/ipc/schemas';
import type { QuestionImportDto } from '@shared/types';

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-p0fix-test-'));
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

function choiceReq(overrides: Partial<SaveQuestionReq> & { stem: string }): SaveQuestionReq {
  return {
    id: undefined,
    type: 'single_choice',
    options: { A: '甲', B: '乙', C: '丙', D: '丁' },
    correctAnswer: ['A'],
    explanation: '解析略',
    module: 'quantitative',
    subModule: '数量关系',
    difficulty: 3,
    source: 'P0测试',
    year: 2025,
    cognitiveLevel: 'understand',
    material: null,
    groupId: null,
    tags: [],
    ...overrides
  };
}

describe('P0-2 deleteQuestions：不影响无关会话（真实 SQLite）', () => {
  it('不含被删题的会话物化计数完全不被触碰', () => {
    const ctx = getDb();
    // 两题：qKeep 留在库里，qDel 将被删除
    const qKeep = mustSave(saveQuestion(ctx, choiceReq({ stem: 'P0无关会话保留题' })));
    const qDel = mustSave(saveQuestion(ctx, choiceReq({ stem: 'P0无关会话待删题' })));
    const qOther = mustSave(saveQuestion(ctx, choiceReq({ stem: 'P0另一卷独立题' })));

    // 会话 A：含 qDel（将被清洗）
    const sessA = startSession(ctx, { mode: 'sequential', title: '含死题卷', questionIds: [qKeep, qDel] });
    saveAnswer(ctx, {
      sessionId: sessA.sessionId,
      questionId: qKeep,
      userAnswer: 'A',
      timeSpentSeconds: 10,
      markedUncertain: false,
      markedFavorite: false
    });

    // 会话 B：完全不含被删题——修复前它的计数也会被无差别重算覆写
    const sessB = startSession(ctx, { mode: 'sequential', title: '无关卷', questionIds: [qOther] });
    saveAnswer(ctx, {
      sessionId: sessB.sessionId,
      questionId: qOther,
      userAnswer: 'B', // 正确 A → 错
      timeSpentSeconds: 10,
      markedUncertain: false,
      markedFavorite: false
    });

    // 读取会话 B 的原始计数快照
    const before = ctx.raw
      .prepare('SELECT question_ids, answered_count, correct_count, total_questions FROM practice_sessions WHERE id = ?')
      .get(sessB.sessionId) as { question_ids: string; answered_count: number; correct_count: number; total_questions: number };

    deleteQuestions(ctx, [qDel]);

    // 会话 B：计数与 question_ids 必须与删除前完全一致（未被覆写）
    const after = ctx.raw
      .prepare('SELECT question_ids, answered_count, correct_count, total_questions FROM practice_sessions WHERE id = ?')
      .get(sessB.sessionId) as { question_ids: string; answered_count: number; correct_count: number; total_questions: number };
    expect(after.question_ids).toBe(before.question_ids);
    expect(after.answered_count).toBe(before.answered_count);
    expect(after.correct_count).toBe(before.correct_count);
    expect(after.total_questions).toBe(before.total_questions);

    // 会话 A：正确清洗——qDel 被剔除，计数重算（qKeep 答对 1 题）
    const sessARow = ctx.raw
      .prepare('SELECT question_ids, answered_count, correct_count, total_questions FROM practice_sessions WHERE id = ?')
      .get(sessA.sessionId) as { question_ids: string; answered_count: number; correct_count: number; total_questions: number };
    expect(JSON.parse(sessARow.question_ids)).toEqual([qKeep]);
    expect(sessARow.total_questions).toBe(1);
    expect(sessARow.answered_count).toBe(1);
    expect(sessARow.correct_count).toBe(1);

    deleteQuestions(ctx, [qKeep, qOther]);
  });

  it('大量无关会话时删除性能达标（200 会话 < 500ms）', () => {
    const ctx = getDb();
    const qVictim = mustSave(saveQuestion(ctx, choiceReq({ stem: 'P0性能受害人题' })));
    const qBystander = mustSave(saveQuestion(ctx, choiceReq({ stem: 'P0性能旁观者题' })));

    // 200 个不含受害题的会话（修复前每个都会被拉到内存重算）
    const bystanderSessions: string[] = [];
    for (let i = 0; i < 200; i += 1) {
      const s = startSession(ctx, { mode: 'random', title: `旁观卷${i}`, questionIds: [qBystander] });
      bystanderSessions.push(s.sessionId);
    }
    // 1 个含受害题的会话
    const hit = startSession(ctx, { mode: 'sequential', title: '受害卷', questionIds: [qVictim] });

    const t0 = Date.now();
    deleteQuestions(ctx, [qVictim]);
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(500);

    // 受害会话被清洗为空
    const hitRow = ctx.raw
      .prepare('SELECT total_questions FROM practice_sessions WHERE id = ?')
      .get(hit.sessionId) as { total_questions: number };
    expect(hitRow.total_questions).toBe(0);

    // 抽查 3 个旁观会话：total_questions 仍为 1（未被覆写）
    for (const sid of [bystanderSessions[0], bystanderSessions[100], bystanderSessions[199]]) {
      const row = ctx.raw
        .prepare('SELECT total_questions FROM practice_sessions WHERE id = ?')
        .get(sid) as { total_questions: number };
      expect(row.total_questions).toBe(1);
    }

    // 清理旁观会话（避免污染其他测试）
    ctx.raw.prepare(`DELETE FROM practice_sessions WHERE title LIKE '旁观卷%'`).run();
    deleteQuestions(ctx, [qBystander]);
  });
});

describe('P0-1 导入 overwrite 标签语义（真实 SQLite）', () => {
  function importDto(stem: string, tags: string[]): QuestionImportDto {
    return {
      type: 'single_choice',
      stem,
      options: { A: '甲', B: '乙' },
      correctAnswer: 'A',
      module: 'quantitative',
      subModule: '数量关系',
      tags
    };
  }

  function tagsOf(ctx: ReturnType<typeof getDb>, questionId: string): string[] {
    const rows = ctx.raw
      .prepare(
        `SELECT t.name AS name FROM question_tags qt JOIN tags t ON t.id = qt.tag_id WHERE qt.question_id = ? ORDER BY t.name`
      )
      .all(questionId) as Array<{ name: string }>;
    return rows.map((r) => r.name);
  }

  it('preserveUserTags=true（默认）：用户手工标签保留，导入标签叠加', () => {
    const ctx = getDb();
    // 先入一题并挂手工标签
    const qid = mustSave(saveQuestion(ctx, choiceReq({ stem: 'P0导入合并语义题', tags: ['我的手工标签'] })));
    expect(tagsOf(ctx, qid)).toEqual(['我的手工标签']);

    // 同题干导入（指纹命中 overwrite），带新标签，preserveUserTags=true
    executeImport(ctx, [importDto('P0导入合并语义题', ['导入新标签'])], 'overwrite', null, true);

    const names = tagsOf(ctx, qid);
    expect(names).toContain('我的手工标签');
    expect(names).toContain('导入新标签');
    deleteQuestions(ctx, [qid]);
  });

  it('preserveUserTags=false：清空旧标签，以导入文件为准', () => {
    const ctx = getDb();
    const qid = mustSave(saveQuestion(ctx, choiceReq({ stem: 'P0导入替换语义题', tags: ['我的手工标签'] })));

    executeImport(ctx, [importDto('P0导入替换语义题', ['导入新标签'])], 'overwrite', null, false);

    expect(tagsOf(ctx, qid)).toEqual(['导入新标签']);
    deleteQuestions(ctx, [qid]);
  });

  it('preserveUserTags 缺省等价于 true（向后兼容）', () => {
    const ctx = getDb();
    const qid = mustSave(saveQuestion(ctx, choiceReq({ stem: 'P0导入缺省语义题', tags: ['我的手工标签'] })));

    // 第 5 参省略 → 默认 true
    executeImport(ctx, [importDto('P0导入缺省语义题', ['导入新标签'])], 'overwrite', null);

    const names = tagsOf(ctx, qid);
    expect(names).toContain('我的手工标签');
    deleteQuestions(ctx, [qid]);
  });

  it('skip / keep 策略不受 preserveUserTags 影响', () => {
    const ctx = getDb();
    void randomUUID; // 保持 import 使用
    const qid = mustSave(saveQuestion(ctx, choiceReq({ stem: 'P0导入无关策略题', tags: ['我的手工标签'] })));

    // skip：不做任何改动
    const summary = executeImport(ctx, [importDto('P0导入无关策略题', ['导入新标签'])], 'skip', null, false);
    expect(summary.skipped).toBe(1);
    expect(tagsOf(ctx, qid)).toEqual(['我的手工标签']);
    deleteQuestions(ctx, [qid]);
  });
});

describe('P0-3 settings IPC 键白名单（契约层）', () => {
  it('放行 UI 偏好键；拦截 ai.config / 加密密钥 / 业务数据键', () => {
    // 放行：UI 偏好
    expect(kvSetReqSchema.safeParse({ key: 'appearance', value: '{}' }).success).toBe(true);
    expect(kvGetReqSchema.safeParse({ key: 'theme' }).success).toBe(true);
    expect(kvSetReqSchema.safeParse({ key: 'ui.zoom', value: '1' }).success).toBe(true);
    expect(kvSetReqSchema.safeParse({ key: 'practice.timerMode', value: 'down' }).success).toBe(true);

    // 拦截：系统键与业务数据键（渲染层不得覆写）
    expect(kvSetReqSchema.safeParse({ key: 'ai.config', value: 'x' }).success).toBe(false);
    expect(kvSetReqSchema.safeParse({ key: 'ai.apiKey.enc', value: 'x' }).success).toBe(false);
    expect(kvSetReqSchema.safeParse({ key: 'draft:session-1', value: 'x' }).success).toBe(false);
    expect(kvSetReqSchema.safeParse({ key: 'essay:highlights:q1', value: 'x' }).success).toBe(false);
    expect(kvGetReqSchema.safeParse({ key: 'ai.config' }).success).toBe(false);
  });
});

describe('deleteQuestions：脏 JSON 不阻断删除（真实 SQLite）', () => {
  it('special_drills / practice_sessions 存在非法 question_ids 时仍能删除题目', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, choiceReq({ stem: '脏 JSON 删除题（不应被一行坏数据卡住）' })));
    const s = startSession(ctx, { mode: 'sequential', title: '脏 JSON 会话', questionIds: [q] });

    // 模拟历史遗留 / 手工改库产生的非法 JSON
    ctx.raw
      .prepare('UPDATE practice_sessions SET question_ids = ? WHERE id = ?')
      .run('not-a-json-array', s.sessionId);
    ctx.raw
      .prepare(
        `INSERT INTO special_drills
           (id, title, target_module, target_tags, question_ids, generated_by, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(randomUUID(), '脏 JSON 专题', 'verbal', '[]', '{broken', 'rule', 'pending', Date.now());

    expect(() => deleteQuestions(ctx, [q])).not.toThrow();
    const left = ctx.raw.prepare('SELECT COUNT(*) AS c FROM questions WHERE id = ?').get(q) as { c: number };
    expect(left.c).toBe(0);
  });
});
