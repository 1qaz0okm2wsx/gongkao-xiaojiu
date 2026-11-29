/**
 * tests/dbIntegration.test.ts — 走真实 SQLite 的服务层集成测试。
 *
 * 通过 GONGKAO_DB_PATH 指向临时库触发 db/client 的测试路径（不触碰 electron app.getPath），
 * 覆盖 questionService 与 sessionService 的落库行为：指纹查重、判分计数、会话恢复、
 * 交卷校正、错题池与二刷计数。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SaveQuestionReq } from '@main/ipc/contract';

// db/client 顶层 import electron；测试环境不会走到 app.getPath（GONGKAO_DB_PATH 命中即返回）
vi.mock('electron', () => ({}));

import { closeDb, getDb } from '@main/db/client';
import {
  deleteQuestions,
  getQuestionHistory,
  listQuestions,
  saveQuestion,
  validateQuestionInput
} from '@main/services/questionService';
import {
  finishSession,
  getSession,
  saveAnswer,
  startSession,
  deleteSessions,
  wrongQuestionPool
} from '@main/services/sessionService';
import { generateDrill, listDrills } from '@main/services/drillService';
import { saveNote } from '@main/services/notesService';
import { errorDistribution } from '@main/services/analytics';

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-db-test-'));
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'test.db');
});

afterAll(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  rmSync(tmpDir, { recursive: true, force: true });
});

/** 保存必须成功：命中查重时直接失败（测试数据不应重复） */
function mustSave(res: { id: string } | 'duplicate'): string {
  if (res === 'duplicate') throw new Error('测试数据意外命中查重');
  return res.id;
}

/** 构造合法的选择题保存请求 */
function choiceReq(overrides: Partial<SaveQuestionReq> & { stem: string }): SaveQuestionReq {
  return {
    id: undefined,
    type: 'single_choice',
    options: { A: '选项甲', B: '选项乙', C: '选项丙', D: '选项丁' },
    correctAnswer: ['A'],
    explanation: '解析略',
    module: 'political_theory',
    subModule: '马原',
    difficulty: 3,
    source: '测试题库',
    year: 2025,
    cognitiveLevel: 'understand',
    material: null,
    groupId: null,
    tags: [],
    ...overrides
  };
}

describe('questionService 集成（真实 SQLite）', () => {
  it('保存题目 -> 题干相同判重 -> 列表可查 -> 删除生效', () => {
    const ctx = getDb();
    const first = mustSave(saveQuestion(ctx, choiceReq({ stem: '下列说法正确的是哪一项？' })));

    // 相同题干（归一化后指纹一致）→ 重复
    const dup = saveQuestion(ctx, choiceReq({ stem: '下列说法正确的是哪一项？' }));
    expect(dup).toBe('duplicate');

    // 列表与筛选
    const page = listQuestions(ctx, { page: 1, pageSize: 10, filters: { modules: ['political_theory'] } });
    expect(page.total).toBe(1);
    expect(page.items[0]?.stem).toContain('哪一项');

    const empty = listQuestions(ctx, { page: 1, pageSize: 10, filters: { modules: ['shenlun_essay'] } });
    expect(empty.total).toBe(0);

    // 删除
    const removed = deleteQuestions(ctx, [first]);
    expect(removed).toBe(1);
    expect(listQuestions(ctx, { page: 1, pageSize: 10, filters: {} }).total).toBe(0);
  });

  it('validateQuestionInput 拦截非法输入', () => {
    expect(validateQuestionInput(choiceReq({ stem: '   ' }))).toBe('题干不能为空');
    expect(
      validateQuestionInput(choiceReq({ stem: '多选', type: 'multiple_choice', correctAnswer: [] }))
    ).toBe('多选题至少一个正确答案');
    expect(
      validateQuestionInput(choiceReq({ stem: '单选两解', correctAnswer: ['A', 'B'] }))
    ).toBe('单选题有且仅有一个正确答案');
    expect(
      validateQuestionInput(choiceReq({ stem: '字母越界', correctAnswer: ['E'] }))
    ).toBe('答案字母 E 不在选项中');
    expect(
      validateQuestionInput(choiceReq({ stem: '合法', correctAnswer: ['a'] }))
    ).toBeNull();
  });
});

describe('sessionService 集成（真实 SQLite）', () => {
  it('questionIds 重复时去重，不会误报「部分题目不存在」', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, choiceReq({ stem: '去重会话题' })));
    const started = startSession(ctx, {
      mode: 'sequential',
      title: '重复 id 会话',
      questionIds: [q, q, q]
    });
    const session = getSession(ctx, started.sessionId);
    expect(session?.session.totalQuestions).toBe(1);
    expect(session?.questions.map((item) => item.id)).toEqual([q]);
    deleteSessions(ctx, [started.sessionId]);
  });

  it('倒计时小于 2 分钟明确报错，不静默改写', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, choiceReq({ stem: '倒计时校验题' })));
    expect(() =>
      startSession(ctx, {
        mode: 'sequential',
        title: '非法倒计时',
        questionIds: [q],
        durationSeconds: 60
      })
    ).toThrow(/最少 2 分钟/);
  });

  it('开卷 -> 逐题判分落库 -> 计数同步 -> 恢复 -> 交卷校正 -> 错题池 -> 二刷计数', () => {
    const ctx = getDb();
    const q1 = mustSave(saveQuestion(ctx, choiceReq({ stem: '第一题：国家的本质是什么？', correctAnswer: ['B'] })));
    const q2 = mustSave(saveQuestion(ctx, choiceReq({ stem: '第二题：矛盾的同一性是指？', correctAnswer: ['C'] })));
    const q3 = mustSave(
      saveQuestion(
        ctx,
        choiceReq({
          stem: '第三题：请论述实践与认识的关系。',
          type: 'essay',
          options: null,
          correctAnswer: '实践是认识的基础。',
          module: 'shenlun_essay'
        })
      )
    );
    const ids = [q1, q2, q3];

    // 开卷
    const started = startSession(ctx, { mode: 'sequential', title: '集成测试卷', questionIds: ids });
    const fresh = getSession(ctx, started.sessionId);
    expect(fresh).not.toBeNull();
    expect(fresh?.questions.map((q) => q.id)).toEqual(ids);
    expect(fresh?.records).toHaveLength(0);

    // 第一题答对
    const r1 = saveAnswer(ctx, {
      sessionId: started.sessionId,
      questionId: q1,
      userAnswer: 'B',
      timeSpentSeconds: 20,
      markedUncertain: false,
      markedFavorite: false
    });
    expect(r1.isCorrect).toBe(true);
    expect(r1.correctAnswer).toEqual(['B']);

    // 第二题答错
    const r2 = saveAnswer(ctx, {
      sessionId: started.sessionId,
      questionId: q2,
      userAnswer: 'A',
      timeSpentSeconds: 15,
      markedUncertain: true,
      markedFavorite: false,
      errorReasonTag: '审题失误'
    });
    expect(r2.isCorrect).toBe(false);

    // 第三题主观题：落库但自动判分为 null（不计入对错）
    const r3 = saveAnswer(ctx, {
      sessionId: started.sessionId,
      questionId: q3,
      userAnswer: '实践是认识的来源。',
      timeSpentSeconds: 300,
      markedUncertain: false,
      markedFavorite: true
    });
    expect(r3.isCorrect).toBeNull();

    // 会话计数同步：自动判分两题 + 主观题有非空答案（计入已答、不计对错）
    const mid = getSession(ctx, started.sessionId);
    expect(mid?.session.answeredCount).toBe(3);
    expect(mid?.session.correctCount).toBe(1);
    expect(mid?.records).toHaveLength(3);

    // 恢复语义：记录含标记与错因，供 hydrate 还原答题卡
    const rec2 = mid?.records.find((r) => r.questionId === q2);
    expect(rec2?.markedUncertain).toBe(true);
    expect(rec2?.errorReasonTag).toBe('审题失误');
    const rec3 = mid?.records.find((r) => r.questionId === q3);
    expect(rec3?.isCorrect).toBeNull();

    // 交卷：主进程时间校正 + 计数复核
    const finished = finishSession(ctx, started.sessionId);
    expect(finished.totalQuestions).toBe(3);
    expect(finished.answeredCount).toBe(3);
    expect(finished.correctCount).toBe(1);
    expect(finished.totalTimeSeconds).toBeGreaterThanOrEqual(0);

    // 错题池：最近一次作答错误的题目
    const wrong = wrongQuestionPool(ctx, 10);
    expect(wrong).toEqual([q2]);

    // 二刷：新会话中再做 q1，redoCount 应计 1（出现在 1 个其他会话）
    const again = startSession(ctx, { mode: 'random', title: '二刷卷', questionIds: [q1] });
    const redo = saveAnswer(ctx, {
      sessionId: again.sessionId,
      questionId: q1,
      userAnswer: 'b', // 大小写不敏感
      timeSpentSeconds: 10,
      markedUncertain: false,
      markedFavorite: false
    });
    expect(redo.isCorrect).toBe(true);
    expect(redo.redoCount).toBe(1);

    // 同题同会话重复提交 = upsert，不产生新记录
    saveAnswer(ctx, {
      sessionId: again.sessionId,
      questionId: q1,
      userAnswer: 'B',
      timeSpentSeconds: 12,
      markedUncertain: false,
      markedFavorite: false
    });
    const last = getSession(ctx, again.sessionId);
    expect(last?.records).toHaveLength(1);
    expect(last?.records[0]?.timeSpentSeconds).toBe(12);

    // 清理本轮题目，保证库可复用
    deleteQuestions(ctx, [...ids, q1]);
  });
});

describe('drillService answerScope 集成（真实 SQLite）', () => {
  it('仅未做/仅错题按最近一次记录过滤；空池回退全部并提示', () => {
    const ctx = getDb();
    const qa = mustSave(
      saveQuestion(
        ctx,
        choiceReq({ stem: '范围A：已做对的题', correctAnswer: ['A'], module: 'quantitative', subModule: '数量关系' })
      )
    );
    const qb = mustSave(
      saveQuestion(
        ctx,
        choiceReq({ stem: '范围B：最近做错的题', correctAnswer: ['B'], module: 'quantitative', subModule: '数量关系' })
      )
    );
    const qc = mustSave(
      saveQuestion(
        ctx,
        choiceReq({ stem: '范围C：未做过的题', correctAnswer: ['C'], module: 'quantitative', subModule: '数量关系' })
      )
    );

    // qa 做对、qb 做错；qc 保持未做
    const started = startSession(ctx, { mode: 'sequential', title: '范围过滤卷', questionIds: [qa, qb] });
    saveAnswer(ctx, {
      sessionId: started.sessionId,
      questionId: qa,
      userAnswer: 'A',
      timeSpentSeconds: 20,
      markedUncertain: false,
      markedFavorite: false
    });
    saveAnswer(ctx, {
      sessionId: started.sessionId,
      questionId: qb,
      userAnswer: 'A', // 正确答案 B → 错
      timeSpentSeconds: 15,
      markedUncertain: false,
      markedFavorite: false
    });

    // 仅未做：只 qc；仅错题：只 qb
    const undone = generateDrill(ctx, { targetModule: 'quantitative', count: 10, useAi: false, answerScope: 'undone' });
    expect(undone.drill.questionIds).toEqual([qc]);
    const wrong = generateDrill(ctx, { targetModule: 'quantitative', count: 10, useAi: false, answerScope: 'wrong' });
    expect(wrong.drill.questionIds).toEqual([qb]);
    const all = generateDrill(ctx, { targetModule: 'quantitative', count: 10, useAi: false });
    expect(all.drill.questionIds.length).toBe(3);

    // qc 做对后模块内再无未做题 → undone 空池回退全部并出 warning
    const started2 = startSession(ctx, { mode: 'sequential', title: '范围回退卷', questionIds: [qc] });
    saveAnswer(ctx, {
      sessionId: started2.sessionId,
      questionId: qc,
      userAnswer: 'C',
      timeSpentSeconds: 10,
      markedUncertain: false,
      markedFavorite: false
    });
    const undone2 = generateDrill(ctx, { targetModule: 'quantitative', count: 10, useAi: false, answerScope: 'undone' });
    expect(undone2.drill.questionIds.length).toBe(3);
    expect(undone2.warnings.join('')).toContain('没有未做过的题');

    // listDrills 进度统计（对齐粉笔专题卡"已做 x/y"）
    const drills = listDrills(ctx);
    const scopeDrill = drills.find((d) => d.id === wrong.drill.id);
    expect(scopeDrill).toBeDefined();
    expect(scopeDrill?.answeredCount).toBe(1); // wrong drill 仅含 qb，qb 已有作答记录
    const allDrill = drills.find((d) => d.id === all.drill.id);
    expect(allDrill?.answeredCount).toBe(3); // 全量 drill 三题均已有作答记录

    // 清理
    deleteQuestions(ctx, [qa, qb, qc]);
  });
});

describe('deleteQuestions 级联清洗集成（真实 SQLite）', () => {
  it('删题清洗笔记/专题/会话软引用并重算计数，错题池只含活题', () => {
    const ctx = getDb();
    const qa = mustSave(
      saveQuestion(
        ctx,
        choiceReq({ stem: '级联A：将被删除的错题', correctAnswer: ['A'], module: 'quantitative', subModule: '数量关系' })
      )
    );
    const qb = mustSave(
      saveQuestion(
        ctx,
        choiceReq({ stem: '级联B：保留的正确题', correctAnswer: ['B'], module: 'quantitative', subModule: '数量关系' })
      )
    );

    // 做题：qa 错、qb 对
    const started = startSession(ctx, { mode: 'sequential', title: '级联测试卷', questionIds: [qa, qb] });
    saveAnswer(ctx, {
      sessionId: started.sessionId,
      questionId: qa,
      userAnswer: 'B', // 正确 A → 错
      timeSpentSeconds: 10,
      markedUncertain: false,
      markedFavorite: false
    });
    saveAnswer(ctx, {
      sessionId: started.sessionId,
      questionId: qb,
      userAnswer: 'B',
      timeSpentSeconds: 10,
      markedUncertain: false,
      markedFavorite: false
    });

    // 笔记挂到 qa；错题池此刻含 qa
    saveNote(ctx, { targetType: 'question', targetId: qa, title: '级联笔记', contentMarkdown: '错因' });
    expect(wrongQuestionPool(ctx, 10)).toContain(qa);

    // 专题包含 qa + qb（模块内恰好这两题）
    const drill = generateDrill(ctx, { targetModule: 'quantitative', count: 2, useAi: false });
    expect([...drill.drill.questionIds].sort()).toEqual([qa, qb].sort());

    // 删除 qa
    expect(deleteQuestions(ctx, [qa])).toBe(1);

    // 笔记被清洗
    const noteCnt = ctx.raw.prepare('SELECT COUNT(*) AS n FROM notes WHERE target_id = ?').get(qa) as {
      n: number;
    };
    expect(noteCnt.n).toBe(0);

    // 专题 questionIds 剔除 qa，只剩 qb
    const drills = listDrills(ctx);
    const kept = drills.find((d) => d.id === drill.drill.id);
    expect(kept?.questionIds).toEqual([qb]);

    // 会话 JSON questionIds 清洗 + 物化计数重算（qa 的错题记录被外键级联删除）
    const row = ctx.raw
      .prepare(
        'SELECT question_ids, answered_count, correct_count, total_questions FROM practice_sessions WHERE id = ?'
      )
      .get(started.sessionId) as {
      question_ids: string;
      answered_count: number;
      correct_count: number;
      total_questions: number;
    };
    expect(JSON.parse(row.question_ids)).toEqual([qb]);
    expect(row.answered_count).toBe(1);
    expect(row.correct_count).toBe(1);
    expect(row.total_questions).toBe(1);

    // 错题池不再返回死题；详情查询不再返回 qa
    expect(wrongQuestionPool(ctx, 10)).not.toContain(qa);
    expect(getSession(ctx, started.sessionId)?.questions.map((q) => q.id)).toEqual([qb]);

    // 清理
    deleteQuestions(ctx, [qb]);
  });
});

describe('错因分布双视角（all/wrong/lucky）', () => {
  it('三种 scope 统计口径正确', () => {
    const ctx = getDb();
    const q1 = mustSave(
      saveQuestion(ctx, choiceReq({ stem: '视角A错题', correctAnswer: ['A'], module: 'quantitative', subModule: '数量关系' }))
    );
    const q2 = mustSave(
      saveQuestion(ctx, choiceReq({ stem: '视角B蒙对', correctAnswer: ['B'], module: 'quantitative', subModule: '数量关系' }))
    );
    const q3 = mustSave(
      saveQuestion(ctx, choiceReq({ stem: '视角C无标记', correctAnswer: ['C'], module: 'quantitative', subModule: '数量关系' }))
    );
    const started = startSession(ctx, { mode: 'sequential', title: '视角测试卷', questionIds: [q1, q2, q3] });
    saveAnswer(ctx, {
      sessionId: started.sessionId,
      questionId: q1,
      userAnswer: 'B', // 错，标"粗心大意"
      timeSpentSeconds: 10,
      markedUncertain: false,
      markedFavorite: false,
      errorReasonTag: '粗心大意'
    });
    saveAnswer(ctx, {
      sessionId: started.sessionId,
      questionId: q2,
      userAnswer: 'B', // 对，标"蒙对"
      timeSpentSeconds: 10,
      markedUncertain: true,
      markedFavorite: false,
      errorReasonTag: '蒙对'
    });
    saveAnswer(ctx, {
      sessionId: started.sessionId,
      questionId: q3,
      userAnswer: 'C', // 对，无标记
      timeSpentSeconds: 10,
      markedUncertain: false,
      markedFavorite: false
    });

    const all = errorDistribution(ctx, undefined, 'all');
    const wrong = errorDistribution(ctx, undefined, 'wrong');
    const lucky = errorDistribution(ctx, undefined, 'lucky');

    // all：真实错题 + 蒙对都统计
    expect(all.find((i) => i.tag === '粗心大意')?.count).toBe(1);
    expect(all.find((i) => i.tag === '蒙对')?.count).toBe(1);
    // wrong：仅真实错题
    expect(wrong.find((i) => i.tag === '粗心大意')?.count).toBe(1);
    expect(wrong.find((i) => i.tag === '蒙对')).toBeUndefined();
    // lucky：仅蒙对标记
    expect(lucky.find((i) => i.tag === '蒙对')?.count).toBe(1);
    expect(lucky.find((i) => i.tag === '粗心大意')).toBeUndefined();

    // 清理
    deleteQuestions(ctx, [q1, q2, q3]);
  });

  it('仅浏览未作答：只记录用时，不判分、不进错题池、仍算未做（供恢复定位）', () => {
    const ctx = getDb();
    const qView = mustSave(
      saveQuestion(ctx, choiceReq({ stem: '浏览卷：只看不答的题', correctAnswer: ['B'], module: 'verbal', subModule: '主旨概括' }))
    );
    const qWrong = mustSave(
      saveQuestion(ctx, choiceReq({ stem: '浏览卷：真错题', correctAnswer: ['A'], module: 'verbal', subModule: '主旨概括' }))
    );

    const started = startSession(ctx, { mode: 'sequential', title: '浏览卷', questionIds: [qView, qWrong] });
    // 模拟切题落盘：qView 只浏览（无答案，仅用时）
    saveAnswer(ctx, {
      sessionId: started.sessionId,
      questionId: qView,
      userAnswer: null,
      timeSpentSeconds: 8,
      markedUncertain: false,
      markedFavorite: false
    });
    // qView 真做错
    saveAnswer(ctx, {
      sessionId: started.sessionId,
      questionId: qWrong,
      userAnswer: 'C',
      timeSpentSeconds: 9,
      markedUncertain: false,
      markedFavorite: false
    });

    const mid = getSession(ctx, started.sessionId);
    expect(mid?.session.answeredCount).toBe(1);
    const recView = mid?.records.find((r) => r.questionId === qView);
    expect(recView?.isCorrect).toBeNull();
    expect(recView?.userAnswer).toBeNull();
    expect(recView?.timeSpentSeconds).toBe(8);

    // 错题池只含真错题，不含仅浏览的题
    expect(wrongQuestionPool(ctx, 10)).toEqual([qWrong]);

    // 专题「仅未做」口径：qView 仍算未做（仅浏览不算做过）
    const drill = generateDrill(ctx, { targetModule: 'verbal', count: 10, useAi: false, answerScope: 'undone' });
    expect(drill.drill.questionIds).toContain(qView);
    expect(drill.drill.questionIds).not.toContain(qWrong);
  });
});

describe('易错项（question:history topWrong）', () => {
  it('历史错选中被选最多的选项作为易错项；多选答案排序归一', () => {
    const ctx = getDb();
    const qSingle = mustSave(
      saveQuestion(
        ctx,
        choiceReq({ stem: '易错项：单选题', correctAnswer: ['B'], module: 'verbal', subModule: '主旨概括' })
      )
    );
    const qMulti = mustSave(
      saveQuestion(
        ctx,
        choiceReq({
          stem: '易错项：多选题',
          type: 'multiple_choice',
          correctAnswer: ['A', 'B'],
          module: 'verbal',
          subModule: '主旨概括'
        })
      )
    );
    // 单选：错选 A 两次、C 一次 → 易错项 A（2 次）。同会话同题是 upsert，需分不同会话累计
    for (const ans of ['A', 'A', 'C']) {
      const s = startSession(ctx, { mode: 'sequential', title: '易错项单选尝试', questionIds: [qSingle] });
      saveAnswer(ctx, {
        sessionId: s.sessionId,
        questionId: qSingle,
        userAnswer: ans,
        timeSpentSeconds: 10,
        markedUncertain: false,
        markedFavorite: false
      });
    }
    // 多选：错选 ["C","A"] 与 ["A","C"] → 归一为 "AC"，计数 2（两个不同会话）
    for (const ans of [['C', 'A'], ['A', 'C']]) {
      const s = startSession(ctx, { mode: 'sequential', title: '易错项多选尝试', questionIds: [qMulti] });
      saveAnswer(ctx, {
        sessionId: s.sessionId,
        questionId: qMulti,
        userAnswer: ans,
        timeSpentSeconds: 10,
        markedUncertain: false,
        markedFavorite: false
      });
    }

    const single = getQuestionHistory(ctx, qSingle);
    expect(single.attempts).toBe(3);
    expect(single.correct).toBe(0);
    expect(single.topWrong).toBe('A');
    expect(single.topWrongCount).toBe(2);

    const multi = getQuestionHistory(ctx, qMulti);
    expect(multi.topWrong).toBe('AC');
    expect(multi.topWrongCount).toBe(2);

    // 无错选时易错项为空
    const qClean = mustSave(
      saveQuestion(ctx, choiceReq({ stem: '易错项：全对题', correctAnswer: ['A'], module: 'verbal', subModule: '主旨概括' }))
    );
    const started2 = startSession(ctx, { mode: 'sequential', title: '易错项空态卷', questionIds: [qClean] });
    saveAnswer(ctx, {
      sessionId: started2.sessionId,
      questionId: qClean,
      userAnswer: 'A',
      timeSpentSeconds: 10,
      markedUncertain: false,
      markedFavorite: false
    });
    const clean = getQuestionHistory(ctx, qClean);
    expect(clean.attempts).toBe(1);
    expect(clean.correct).toBe(1);
    expect(clean.topWrong).toBeNull();
    expect(clean.topWrongCount).toBe(0);

    // 清理
    deleteQuestions(ctx, [qSingle, qMulti, qClean]);
  });
});
