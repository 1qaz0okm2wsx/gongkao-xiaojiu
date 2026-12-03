/**
 * tests/latestOutcome.test.ts — question_latest_outcome 物化表一致性测试（真实 SQLite）。
 *
 * 这是本轮最高风险的改动：物化表若与 answer_records 不一致，会静默产生错误数据
 * （错题池少题/多题、模块进度错、排序错）。本测试逐条锁定：
 * 1. 首次作答写入物化行
 * 2. 二次作答更新物化行（错 → 对，订正场景）
 * 3. 「仅浏览未作答」不得进入物化表、也不得顶掉真错题的最近状态
 * 4. 删题清理物化行
 * 5. 合并查重后物化行重算正确
 * 6. 物化表与旧 ROW_NUMBER 口径逐题等价（回归保护）
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SaveQuestionReq } from '@main/ipc/contract';

vi.mock('electron', () => ({}));

import { closeDb, getDb } from '@main/db/client';
import {
  deleteQuestions,
  mergeDuplicates,
  saveQuestion
} from '@main/services/questionService';
import { saveAnswer, startSession, wrongQuestionPool } from '@main/services/sessionService';
import { rebuildLatestOutcomes, setLatestFlag } from '@main/services/latestOutcome';
import { scopeQuestionIds } from '@main/services/analytics';

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-lo-test-'));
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
    source: '物化表测试',
    year: 2025,
    cognitiveLevel: 'understand',
    material: null,
    groupId: null,
    tags: [],
    ...overrides
  };
}

/** 读取物化行（不存在返回 undefined） */
function outcomeRow(ctx: ReturnType<typeof getDb>, qid: string): { is_correct: number | null; answered_count: number } | undefined {
  return ctx.raw
    .prepare('SELECT is_correct, answered_count FROM question_latest_outcome WHERE question_id = ?')
    .get(qid) as { is_correct: number | null; answered_count: number } | undefined;
}

describe('question_latest_flags 时间戳', () => {
  it('重复写同一个 true 不刷新 favoriteAt；先取消再收藏才刷新', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, choiceReq({ stem: '收藏时间戳测试' })));
    setLatestFlag(ctx, q, 'favorite', true);
    ctx.raw.prepare('UPDATE question_latest_flags SET favorite_at = 1000 WHERE question_id = ?').run(q);

    // 切题/提交等非显式路径再次写 true：时间戳必须保持
    setLatestFlag(ctx, q, 'favorite', true);
    const kept = ctx.raw
      .prepare('SELECT favorite_at FROM question_latest_flags WHERE question_id = ?')
      .get(q) as { favorite_at: number };
    expect(kept.favorite_at).toBe(1000);

    setLatestFlag(ctx, q, 'favorite', false);
    const cleared = ctx.raw
      .prepare('SELECT favorite_at FROM question_latest_flags WHERE question_id = ?')
      .get(q) as { favorite_at: number | null };
    expect(cleared.favorite_at).toBeNull();

    setLatestFlag(ctx, q, 'favorite', true);
    const refreshed = ctx.raw
      .prepare('SELECT favorite_at FROM question_latest_flags WHERE question_id = ?')
      .get(q) as { favorite_at: number };
    expect(refreshed.favorite_at).toBeGreaterThan(1000);
  });
});

describe('question_latest_outcome 一致性（真实 SQLite）', () => {
  it('首次作答写入、二次作答更新（订正：错 -> 对）', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, choiceReq({ stem: '物化：订正场景' })));

    const s1 = startSession(ctx, { mode: 'sequential', title: '首答', questionIds: [q] });
    saveAnswer(ctx, {
      sessionId: s1.sessionId, questionId: q, userAnswer: 'B',
      timeSpentSeconds: 10, markedUncertain: false, markedFavorite: false
    });
    expect(outcomeRow(ctx, q)).toMatchObject({ is_correct: 0, answered_count: 1 });
    expect(wrongQuestionPool(ctx, 100)).toContain(q);

    // 订正答对
    const s2 = startSession(ctx, { mode: 'sequential', title: '订正', questionIds: [q] });
    saveAnswer(ctx, {
      sessionId: s2.sessionId, questionId: q, userAnswer: 'A',
      timeSpentSeconds: 10, markedUncertain: false, markedFavorite: false
    });
    expect(outcomeRow(ctx, q)).toMatchObject({ is_correct: 1, answered_count: 2 });
    expect(wrongQuestionPool(ctx, 100)).not.toContain(q);

    deleteQuestions(ctx, [q]);
  });

  it('旧 /compose 错题变式池排除申论题（申论走固定 5 题入口）', () => {
    const ctx = getDb();
    const q = mustSave(
      saveQuestion(
        ctx,
        choiceReq({
          stem: '物化：申论题不进行测错题变式池',
          module: 'shenlun_summary',
          subModule: '归纳概括'
        })
      )
    );
    const s = startSession(ctx, { mode: 'sequential', title: '申论错题', questionIds: [q] });
    saveAnswer(ctx, {
      sessionId: s.sessionId,
      questionId: q,
      userAnswer: 'B',
      timeSpentSeconds: 10,
      markedUncertain: false,
      markedFavorite: false
    });
    expect(outcomeRow(ctx, q)).toMatchObject({ is_correct: 0 });
    expect(wrongQuestionPool(ctx, 100)).not.toContain(q);
    deleteQuestions(ctx, [q]);
  });

  it('「仅浏览未作答」不进物化表、也不顶掉真错题状态', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, choiceReq({ stem: '物化：仅浏览场景' })));

    // 第一场：真答错
    const s1 = startSession(ctx, { mode: 'sequential', title: '真错', questionIds: [q] });
    saveAnswer(ctx, {
      sessionId: s1.sessionId, questionId: q, userAnswer: 'B',
      timeSpentSeconds: 10, markedUncertain: false, markedFavorite: false
    });
    expect(outcomeRow(ctx, q)?.is_correct).toBe(0);

    // 第二场：只看不答（空答案，仅记用时）——若它顶掉最近状态，错题会被误判为已订正
    const s2 = startSession(ctx, { mode: 'sequential', title: '仅浏览', questionIds: [q] });
    saveAnswer(ctx, {
      sessionId: s2.sessionId, questionId: q, userAnswer: null,
      timeSpentSeconds: 8, markedUncertain: false, markedFavorite: false
    });

    // 物化行仍是「答错、1 次已作答」，错题池仍包含该题
    expect(outcomeRow(ctx, q)).toMatchObject({ is_correct: 0, answered_count: 1 });
    expect(wrongQuestionPool(ctx, 100)).toContain(q);

    deleteQuestions(ctx, [q]);
  });

  it('从未作答的题不进物化表；scopeQuestionIds 的「未做」口径正确', () => {
    const ctx = getDb();
    const qDone = mustSave(saveQuestion(ctx, choiceReq({ stem: '物化：已做题' })));
    const qUndone = mustSave(saveQuestion(ctx, choiceReq({ stem: '物化：未做题' })));

    const s = startSession(ctx, { mode: 'sequential', title: '已做', questionIds: [qDone] });
    saveAnswer(ctx, {
      sessionId: s.sessionId, questionId: qDone, userAnswer: 'A',
      timeSpentSeconds: 10, markedUncertain: false, markedFavorite: false
    });

    expect(outcomeRow(ctx, qUndone)).toBeUndefined();

    const undone = scopeQuestionIds(ctx, 'undone');
    expect(undone.has(qUndone)).toBe(true);
    expect(undone.has(qDone)).toBe(false);

    const wrongSet = scopeQuestionIds(ctx, 'wrong');
    expect(wrongSet.has(qDone)).toBe(false); // 答对了
    expect(wrongSet.has(qUndone)).toBe(false); // 没做过

    deleteQuestions(ctx, [qDone, qUndone]);
  });

  it('删题清理物化行', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, choiceReq({ stem: '物化：删题清理' })));
    const s = startSession(ctx, { mode: 'sequential', title: '删题', questionIds: [q] });
    saveAnswer(ctx, {
      sessionId: s.sessionId, questionId: q, userAnswer: 'B',
      timeSpentSeconds: 10, markedUncertain: false, markedFavorite: false
    });
    expect(outcomeRow(ctx, q)).toBeDefined();

    deleteQuestions(ctx, [q]);
    expect(outcomeRow(ctx, q)).toBeUndefined();
  });

  it('合并查重后：保留题的物化行按迁移后的记录重算', () => {
    const ctx = getDb();
    // keep 题无作答，remove 题有答错记录
    const keep = mustSave(saveQuestion(ctx, choiceReq({ stem: '物化：合并保留题' })));
    const remove = mustSave(
      saveQuestion(ctx, choiceReq({ stem: '物化：合并被删题', correctAnswer: ['C'] }))
    );

    const s = startSession(ctx, { mode: 'sequential', title: '合并', questionIds: [remove] });
    saveAnswer(ctx, {
      sessionId: s.sessionId, questionId: remove, userAnswer: 'A',
      timeSpentSeconds: 10, markedUncertain: false, markedFavorite: false
    });

    // 合并：记录迁移到 keep，remove 被删
    mergeDuplicates(ctx, keep, [remove]);

    // 迁移后 keep 应继承「答错」状态
    expect(outcomeRow(ctx, keep)).toMatchObject({ is_correct: 0, answered_count: 1 });
    expect(outcomeRow(ctx, remove)).toBeUndefined();
    expect(wrongQuestionPool(ctx, 100)).toContain(keep);

    deleteQuestions(ctx, [keep]);
  });

  it('合并查重：标签、申论草稿、专题与会话的 JSON 引用一并迁移', () => {
    const ctx = getDb();
    const keep = mustSave(
      saveQuestion(ctx, choiceReq({ stem: '合并迁移：保留题', correctAnswer: ['A'], tags: ['合并标签'] }))
    );
    const remove = mustSave(
      saveQuestion(ctx, choiceReq({ stem: '合并迁移：被删题', correctAnswer: ['B'], tags: ['合并标签'] }))
    );
    const session = startSession(ctx, {
      mode: 'sequential',
      title: '合并迁移会话',
      questionIds: [keep, remove]
    });
    saveAnswer(ctx, {
      sessionId: session.sessionId, questionId: remove, userAnswer: 'A',
      timeSpentSeconds: 10, markedUncertain: false, markedFavorite: false
    });
    ctx.raw
      .prepare(
        `INSERT INTO essay_drafts (id, question_id, draft_content, created_at)
         VALUES ('merge-draft', ?, '申论草稿', ?)`
      )
      .run(remove, Date.now());
    ctx.raw
      .prepare(
        `INSERT INTO special_drills (id, title, target_tags, question_ids, generated_by, status, created_at)
         VALUES ('merge-drill', '合并迁移专题', '[]', ?, 'manual', 'pending', ?)`
      )
      .run(JSON.stringify([keep, remove]), Date.now());

    mergeDuplicates(ctx, keep, [remove]);

    const tagCount = ctx.raw
      .prepare(
        `SELECT COUNT(*) AS c FROM question_tags qt JOIN tags t ON t.id = qt.tag_id
         WHERE qt.question_id = ? AND t.name = '合并标签'`
      )
      .get(keep) as { c: number };
    expect(tagCount.c).toBe(1);

    const draft = ctx.raw
      .prepare('SELECT question_id FROM essay_drafts WHERE id = ?')
      .get('merge-draft') as { question_id: string };
    expect(draft.question_id).toBe(keep);

    const drill = ctx.raw
      .prepare('SELECT question_ids FROM special_drills WHERE id = ?')
      .get('merge-drill') as { question_ids: string };
    expect(JSON.parse(drill.question_ids)).toEqual([keep]);

    const migratedSession = ctx.raw
      .prepare('SELECT question_ids, total_questions, answered_count FROM practice_sessions WHERE id = ?')
      .get(session.sessionId) as { question_ids: string; total_questions: number; answered_count: number };
    expect(JSON.parse(migratedSession.question_ids)).toEqual([keep]);
    expect(migratedSession.total_questions).toBe(1);
    expect(migratedSession.answered_count).toBe(1);

    deleteQuestions(ctx, [keep]);
  });

  it('合并查重：同一套卷里有两道待合并题时必须拒绝，避免卷面少题', () => {
    const ctx = getDb();
    const keep = mustSave(saveQuestion(ctx, choiceReq({ stem: '卷面保护：保留题' })));
    const removeA = mustSave(saveQuestion(ctx, choiceReq({ stem: '卷面保护：待删题A' })));
    const removeB = mustSave(saveQuestion(ctx, choiceReq({ stem: '卷面保护：待删题B' })));
    const now = Date.now();
    ctx.raw
      .prepare(
        `INSERT INTO papers (id, source, year, region, exam_type, variant, difficulty, question_count,
                             image_question_count, chapters, pdf_file, source_url, created_at, updated_at)
         VALUES ('merge-paper', '2026 合并保护卷', 2026, '国考', '国考', '', 3, 2, 0, '[]', NULL, NULL, ?, ?)`
      )
      .run(now, now);
    const insertLink = ctx.raw.prepare(
      `INSERT INTO paper_questions (paper_id, question_id, section_index, question_number)
       VALUES ('merge-paper', ?, 0, ?)`
    );
    insertLink.run(removeA, 1);
    insertLink.run(removeB, 2);

    expect(() => mergeDuplicates(ctx, keep, [removeA, removeB])).toThrow(/卷面题位|缺题/);
    const links = ctx.raw
      .prepare('SELECT COUNT(*) AS c FROM paper_questions WHERE paper_id = ?')
      .get('merge-paper') as { c: number };
    expect(links.c).toBe(2);
    expect(ctx.raw.prepare('SELECT COUNT(*) AS c FROM questions WHERE id IN (?, ?, ?)').get(keep, removeA, removeB)).toMatchObject({ c: 3 });

    ctx.raw.prepare('DELETE FROM paper_questions WHERE paper_id = ?').run('merge-paper');
    ctx.raw.prepare('DELETE FROM papers WHERE id = ?').run('merge-paper');
    deleteQuestions(ctx, [keep, removeA, removeB]);
  });

  it('物化表与旧 ROW_NUMBER 口径逐题等价（回归保护）', () => {
    const ctx = getDb();
    const ids: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      ids.push(mustSave(saveQuestion(ctx, choiceReq({ stem: `物化等价校验题${i}` }))));
    }
    // 每题制造不同的作答序列：答错1次/答错后订正/答对2次/仅浏览/未做…
    const patterns: Array<Array<string | null>> = [
      ['B'],
      ['B', 'A'],
      ['A', 'A'],
      [null],
      ['B', 'B', 'A'],
      ['A'],
      [],
      [null, 'A']
    ];
    for (let i = 0; i < ids.length; i += 1) {
      const qid = ids[i];
      if (qid === undefined) continue;
      for (const ans of patterns[i] ?? []) {
        const s = startSession(ctx, { mode: 'sequential', title: '等价卷', questionIds: [qid] });
        saveAnswer(ctx, {
          sessionId: s.sessionId, questionId: qid, userAnswer: ans,
          timeSpentSeconds: 5, markedUncertain: false, markedFavorite: false
        });
      }
    }

    // 旧口径：ROW_NUMBER 取每题最近一次「已作答」记录
    const legacy = ctx.raw
      .prepare(
        `SELECT question_id, is_correct FROM (
           SELECT ar.question_id AS question_id, ar.is_correct AS is_correct,
                  ROW_NUMBER() OVER (PARTITION BY ar.question_id ORDER BY ar.answered_at DESC, ar.id DESC) AS rn
           FROM answer_records ar
           WHERE (ar.is_correct IS NOT NULL OR (ar.user_answer IS NOT NULL AND length(trim(ar.user_answer)) > 2))
         ) WHERE rn = 1`
      )
      .all() as Array<{ question_id: string; is_correct: number | null }>;
    const legacyMap = new Map(legacy.map((r) => [r.question_id, r.is_correct]));

    const materialized = ctx.raw
      .prepare('SELECT question_id, is_correct FROM question_latest_outcome')
      .all() as Array<{ question_id: string; is_correct: number | null }>;
    const matMap = new Map(materialized.map((r) => [r.question_id, r.is_correct]));

    // 两者键集合与值必须完全一致
    expect([...matMap.keys()].sort()).toEqual([...legacyMap.keys()].sort());
    for (const [qid, correct] of legacyMap) {
      expect(matMap.get(qid)).toBe(correct);
    }

    // 重建函数也要产出同样的结果（迁移/修复路径正确性）
    rebuildLatestOutcomes(ctx);
    const afterRebuild = ctx.raw
      .prepare('SELECT question_id, is_correct FROM question_latest_outcome')
      .all() as Array<{ question_id: string; is_correct: number | null }>;
    const rebuiltMap = new Map(afterRebuild.map((r) => [r.question_id, r.is_correct]));
    expect([...rebuiltMap.keys()].sort()).toEqual([...legacyMap.keys()].sort());
    for (const [qid, correct] of legacyMap) {
      expect(rebuiltMap.get(qid)).toBe(correct);
    }

    deleteQuestions(ctx, ids);
    // 删除后物化表不应残留这些题
    for (const qid of ids) expect(outcomeRow(ctx, qid)).toBeUndefined();
  });
});
