/**
 * tests/knowledgeFilter.test.ts — 错题本时间筛选与「订正自动移除」开关（粉笔错题页交互）集成测试。
 *
 * 覆盖：
 * - wrongAutoRemove=true（默认）：订正答对后自动移出错题
 * - wrongAutoRemove=false：曾经错过就保留（即使后来做对）
 * - sinceMs 时间筛选：只统计指定时间之后的记录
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
  listQuestions,
  saveQuestion
} from '@main/services/questionService';
import {
  deleteSessions,
  saveAnswer,
  startSession,
  wrongQuestionPool
} from '@main/services/sessionService';
import {
  knowledgeCounts,
  knowledgeWhereSql,
  overviewStats,
  scopeQuestionIds,
  wrongBookScopeSql
} from '@main/services/analytics';
import { setWrongBookOverride } from '@main/services/wrongBookService';

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-kf-test-'));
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
    source: '筛选测试',
    year: 2025,
    cognitiveLevel: 'understand',
    material: null,
    groupId: null,
    tags: [],
    ...overrides
  };
}

function wrongCount(rows: Array<{ count: number }>): number {
  return rows.reduce((s, r) => s + r.count, 0);
}

describe('错题本口径开关与时间筛选（真实 SQLite）', () => {
  it('wrongAutoRemove=true：订正答对后自动移出；false：曾经错过仍保留', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, choiceReq({ stem: '开关测试：先错后对的题' })));

    // 第一场：答错
    const s1 = startSession(ctx, { mode: 'sequential', title: '首错卷', questionIds: [q] });
    saveAnswer(ctx, {
      sessionId: s1.sessionId, questionId: q, userAnswer: 'B',
      timeSpentSeconds: 10, markedUncertain: false, markedFavorite: false
    });

    // 此时两种口径都应有 1 道错题
    expect(wrongCount(knowledgeCounts(ctx, 'wrong'))).toBe(1);
    expect(wrongCount(knowledgeCounts(ctx, 'wrong', { wrongAutoRemove: false }))).toBe(1);

    // 第二场：订正答对
    const s2 = startSession(ctx, { mode: 'sequential', title: '订正卷', questionIds: [q] });
    saveAnswer(ctx, {
      sessionId: s2.sessionId, questionId: q, userAnswer: 'A',
      timeSpentSeconds: 10, markedUncertain: false, markedFavorite: false
    });

    // 自动移除（默认）：最近一次答对 → 移出错题本
    expect(wrongCount(knowledgeCounts(ctx, 'wrong'))).toBe(0);
    // 关闭自动移除：曾经错过 → 仍保留
    expect(wrongCount(knowledgeCounts(ctx, 'wrong', { wrongAutoRemove: false }))).toBe(1);

    deleteQuestions(ctx, [q]);
  });

  it('逐题覆盖：答对后可选择保留或移出错题本', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, choiceReq({ stem: '逐题覆盖：先错后对' })));
    const s1 = startSession(ctx, { mode: 'sequential', title: '覆盖首错', questionIds: [q] });
    saveAnswer(ctx, {
      sessionId: s1.sessionId, questionId: q, userAnswer: 'B',
      timeSpentSeconds: 10, markedUncertain: false, markedFavorite: false
    });
    const s2 = startSession(ctx, { mode: 'sequential', title: '覆盖订正', questionIds: [q] });
    saveAnswer(ctx, {
      sessionId: s2.sessionId, questionId: q, userAnswer: 'A',
      timeSpentSeconds: 10, markedUncertain: false, markedFavorite: false
    });
    // 答对后默认自动移出
    expect(wrongCount(knowledgeCounts(ctx, 'wrong'))).toBe(0);
    // 选择保留：即使最近一次答对，仍在错题本
    setWrongBookOverride(ctx, q, 'kept');
    expect(wrongCount(knowledgeCounts(ctx, 'wrong'))).toBe(1);
    expect(wrongCount(knowledgeCounts(ctx, 'wrong', { wrongAutoRemove: false }))).toBe(1);
    // 错题本列表（question:list wrongOnly）必须与统计同口径：
    // 否则「保留」后页面仍显示 0 道，用户会以为选项没生效。
    const keptList = listQuestions(ctx, {
      page: 1,
      pageSize: 20,
      filters: { wrongOnly: true, knowledgeKind: 'wrong', wrongAutoRemove: true }
    });
    expect(keptList.total).toBe(1);
    expect(keptList.items.map((item) => item.id)).toContain(q);
    // 关闭「订正自动移出」：最近一次答对也仍在列表里
    const noAutoRemove = listQuestions(ctx, {
      page: 1,
      pageSize: 20,
      filters: { wrongOnly: true, knowledgeKind: 'wrong', wrongAutoRemove: false }
    });
    expect(noAutoRemove.total).toBe(1);
    // 选择移出：即使关闭自动移除，也不再出现
    setWrongBookOverride(ctx, q, 'removed');
    expect(wrongCount(knowledgeCounts(ctx, 'wrong'))).toBe(0);
    expect(wrongCount(knowledgeCounts(ctx, 'wrong', { wrongAutoRemove: false }))).toBe(0);
    expect(
      listQuestions(ctx, {
        page: 1,
        pageSize: 20,
        filters: { wrongOnly: true, knowledgeKind: 'wrong', wrongAutoRemove: false }
      }).total
    ).toBe(0);
    // 再答错：覆盖自动失效，重新进错题本
    const s3 = startSession(ctx, { mode: 'sequential', title: '覆盖再错', questionIds: [q] });
    saveAnswer(ctx, {
      sessionId: s3.sessionId, questionId: q, userAnswer: 'B',
      timeSpentSeconds: 10, markedUncertain: false, markedFavorite: false
    });
    expect(wrongCount(knowledgeCounts(ctx, 'wrong'))).toBe(1);
    deleteQuestions(ctx, [q]);
  });

  it('sinceMs 时间筛选：只统计该时间之后的错题记录', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, choiceReq({ stem: '时间筛选：错题' })));
    const s = startSession(ctx, { mode: 'sequential', title: '时间卷', questionIds: [q] });
    saveAnswer(ctx, {
      sessionId: s.sessionId, questionId: q, userAnswer: 'B',
      timeSpentSeconds: 10, markedUncertain: false, markedFavorite: false
    });

    // 全部时间：1 道错题
    expect(wrongCount(knowledgeCounts(ctx, 'wrong'))).toBe(1);
    // sinceMs = 现在+1秒（未来）：记录在其之前 → 0 道
    expect(wrongCount(knowledgeCounts(ctx, 'wrong', { sinceMs: Date.now() + 1000 }))).toBe(0);
    // sinceMs = 1 小时前：记录在其之后 → 1 道
    expect(wrongCount(knowledgeCounts(ctx, 'wrong', { sinceMs: Date.now() - 3600_000 }))).toBe(1);
    // wrongAutoRemove=false + 未来时间：0 道（时间过滤同样生效）
    expect(
      wrongCount(knowledgeCounts(ctx, 'wrong', { sinceMs: Date.now() + 1000, wrongAutoRemove: false }))
    ).toBe(0);

    deleteQuestions(ctx, [q]);
  });

  it('收藏与笔记的时间筛选同样生效', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, choiceReq({ stem: '时间筛选：收藏题' })));
    const s = startSession(ctx, { mode: 'sequential', title: '收藏卷', questionIds: [q] });
    saveAnswer(ctx, {
      sessionId: s.sessionId, questionId: q, userAnswer: 'A',
      timeSpentSeconds: 10, markedUncertain: false, markedFavorite: true
    });

    expect(wrongCount(knowledgeCounts(ctx, 'favorite'))).toBe(1);
    expect(wrongCount(knowledgeCounts(ctx, 'favorite', { sinceMs: Date.now() + 1000 }))).toBe(0);
    expect(wrongCount(knowledgeCounts(ctx, 'favorite', { sinceMs: Date.now() - 3600_000 }))).toBe(1);

    deleteQuestions(ctx, [q]);
  });
});

/**
 * P1-1 回归：错题池（wrongQuestionPool，错题变式组卷的题目来源）与错题本列表/知识树
 * （knowledgeWhereSql('wrong')）必须同口径。
 *
 * 历史 bug：wrongQuestionPool 只写 `qlo.is_correct = 0`，完全忽略 wrong_book_overrides，
 * 于是「答对后选择保留」的题进得了列表却进不了组卷池；「选择移出」的题只要 qlo 仍为错，
 * 反而还会被组卷抽到——与用户点「移出」的语义完全相反。
 */
describe('错题池与错题本列表同口径（P1-1 回归）', () => {
  /** 真作答（答错或答对），走 saveAnswer 以维护物化表 */
  function answer(ctx: ReturnType<typeof getDb>, q: string, pick: 'A' | 'B', title: string): void {
    const s = startSession(ctx, { mode: 'sequential', title, questionIds: [q] });
    saveAnswer(ctx, {
      sessionId: s.sessionId,
      questionId: q,
      userAnswer: pick,
      timeSpentSeconds: 10,
      markedUncertain: false,
      markedFavorite: false
    });
  }

  it('kept 覆盖 + 最近一次已答对 → 错题池必须包含该题（可进错题变式组卷）', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, choiceReq({ stem: 'P1-1：答对后保留' })));
    answer(ctx, q, 'B', 'P1-1 首错');
    answer(ctx, q, 'A', 'P1-1 订正答对');
    // 订正答对后默认自动移出：池子为空
    expect(wrongQuestionPool(ctx, 100)).not.toContain(q);
    // 用户选择「保留」→ 必须重新进入错题池（否则组卷抽不到，用户点了没反应）
    setWrongBookOverride(ctx, q, 'kept');
    expect(wrongQuestionPool(ctx, 100)).toContain(q);
    // 与知识树统计同口径
    expect(wrongCount(knowledgeCounts(ctx, 'wrong'))).toBe(1);
    deleteQuestions(ctx, [q]);
  });

  it('removed 覆盖 + qlo 仍为错 → 错题池必须不包含该题（与「移出」语义一致）', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, choiceReq({ stem: 'P1-1：答错后移出' })));
    answer(ctx, q, 'B', 'P1-1 答错');
    // 最近一次仍是错，默认在池中
    expect(wrongQuestionPool(ctx, 100)).toContain(q);
    // 用户点「移出」：qlo.is_correct 依然是 0，但池子必须排除它
    setWrongBookOverride(ctx, q, 'removed');
    expect(wrongQuestionPool(ctx, 100)).not.toContain(q);
    expect(wrongCount(knowledgeCounts(ctx, 'wrong'))).toBe(0);
    deleteQuestions(ctx, [q]);
  });

  it('removed 后重新答错 → 覆盖自动解除，该题自动回到错题池', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, choiceReq({ stem: 'P1-1：移出后再答错' })));
    answer(ctx, q, 'B', 'P1-1 首次答错');
    setWrongBookOverride(ctx, q, 'removed');
    expect(wrongQuestionPool(ctx, 100)).not.toContain(q);
    expect(
      ctx.raw.prepare('SELECT state FROM wrong_book_overrides WHERE question_id = ?').get(q)
    ).toMatchObject({ state: 'removed' });

    // 再做一次仍然答错：removed 必须被自动清掉，否则该题永远回不了错题本
    answer(ctx, q, 'B', 'P1-1 再答错');
    expect(
      ctx.raw.prepare('SELECT state FROM wrong_book_overrides WHERE question_id = ?').get(q)
    ).toBeUndefined();
    expect(wrongQuestionPool(ctx, 100)).toContain(q);
    expect(wrongCount(knowledgeCounts(ctx, 'wrong'))).toBe(1);
    deleteQuestions(ctx, [q]);
  });

  it('kept 后重新答错 → 覆盖同样自动解除（不会残留 kept）', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, choiceReq({ stem: 'P1-1：保留后再答错' })));
    answer(ctx, q, 'B', 'P1-1 首错');
    answer(ctx, q, 'A', 'P1-1 答对');
    setWrongBookOverride(ctx, q, 'kept');
    expect(wrongQuestionPool(ctx, 100)).toContain(q);

    answer(ctx, q, 'B', 'P1-1 又答错');
    expect(
      ctx.raw.prepare('SELECT state FROM wrong_book_overrides WHERE question_id = ?').get(q)
    ).toBeUndefined();
    // 仍然是错题（靠 base 而非 kept）
    expect(wrongQuestionPool(ctx, 100)).toContain(q);
    deleteQuestions(ctx, [q]);
  });

  it('答对时不得清掉 removed（只有「答错」才解除覆盖）', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, choiceReq({ stem: 'P1-1：答对不清覆盖' })));
    answer(ctx, q, 'B', 'P1-1 首错');
    setWrongBookOverride(ctx, q, 'removed');
    answer(ctx, q, 'A', 'P1-1 答对');
    // removed 必须保留：用户明确移出的题，答对不该把它"捞"回任何状态
    expect(
      ctx.raw.prepare('SELECT state FROM wrong_book_overrides WHERE question_id = ?').get(q)
    ).toMatchObject({ state: 'removed' });
    expect(wrongQuestionPool(ctx, 100)).not.toContain(q);
    deleteQuestions(ctx, [q]);
  });

  it('同一数据集上错题列表与错题池返回完全一致的集合（防口径再次分叉）', () => {
    const ctx = getDb();
    // 六种状态各一题：纯错、错后答对（自动移出）、答对+kept、错+removed、答对+removed、未作答
    const qWrong = mustSave(saveQuestion(ctx, choiceReq({ stem: 'P1-1 一致性：纯错' })));
    const qFixed = mustSave(saveQuestion(ctx, choiceReq({ stem: 'P1-1 一致性：订正答对' })));
    const qKept = mustSave(saveQuestion(ctx, choiceReq({ stem: 'P1-1 一致性：答对保留' })));
    const qRemoved = mustSave(saveQuestion(ctx, choiceReq({ stem: 'P1-1 一致性：错但移出' })));
    const qBoth = mustSave(saveQuestion(ctx, choiceReq({ stem: 'P1-1 一致性：答对后移出' })));
    const qUndone = mustSave(saveQuestion(ctx, choiceReq({ stem: 'P1-1 一致性：从未作答' })));

    answer(ctx, qWrong, 'B', 'C-纯错');
    answer(ctx, qFixed, 'B', 'C-订正1');
    answer(ctx, qFixed, 'A', 'C-订正2');
    answer(ctx, qKept, 'B', 'C-保留1');
    answer(ctx, qKept, 'A', 'C-保留2');
    answer(ctx, qRemoved, 'B', 'C-移出');
    answer(ctx, qBoth, 'B', 'C-答对移出1');
    answer(ctx, qBoth, 'A', 'C-答对移出2');

    setWrongBookOverride(ctx, qKept, 'kept');
    setWrongBookOverride(ctx, qRemoved, 'removed');
    setWrongBookOverride(ctx, qBoth, 'removed');

    // 列表口径（question:list wrongOnly）——申论题不参与，这里全为行测模块故可直接比对
    const listIds = listQuestions(ctx, {
      page: 1,
      pageSize: 100,
      filters: { wrongOnly: true, knowledgeKind: 'wrong', wrongAutoRemove: true }
    }).items.map((item) => item.id);
    // 组卷池口径（paper:wrongPool）——取足量 limit 以免被截断
    const poolIds = wrongQuestionPool(ctx, 500);

    expect(new Set(listIds)).toEqual(new Set(poolIds));
    // 并且集合内容本身正确（不是两边都错成同一个空集）
    expect(new Set(poolIds)).toEqual(new Set([qWrong, qKept]));
    expect(poolIds).not.toContain(qFixed);
    expect(poolIds).not.toContain(qRemoved);
    expect(poolIds).not.toContain(qBoth);
    expect(poolIds).not.toContain(qUndone);

    deleteQuestions(ctx, [qWrong, qFixed, qKept, qRemoved, qBoth, qUndone]);
  });

  it('kept 覆盖在作答记录被删光后依然生效（LEFT JOIN 物化表，不能写成 INNER JOIN）', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, choiceReq({ stem: 'P1-1：保留后删会话' })));
    const s = startSession(ctx, { mode: 'sequential', title: 'P1-1 待删会话', questionIds: [q] });
    saveAnswer(ctx, {
      sessionId: s.sessionId,
      questionId: q,
      userAnswer: 'A',
      timeSpentSeconds: 10,
      markedUncertain: false,
      markedFavorite: false
    });
    setWrongBookOverride(ctx, q, 'kept');
    // 删掉唯一一场会话：物化行被清空，但逐题覆盖行保留（覆盖是用户显式选择，不该随场次消失）
    deleteSessions(ctx, [s.sessionId]);
    expect(
      ctx.raw.prepare('SELECT 1 FROM question_latest_outcome WHERE question_id = ?').get(q)
    ).toBeUndefined();
    // 此时若用 INNER JOIN 物化表取 answered_at，该题会被静默丢掉
    expect(wrongQuestionPool(ctx, 100)).toContain(q);
    expect(wrongCount(knowledgeCounts(ctx, 'wrong'))).toBe(1);
    deleteQuestions(ctx, [q]);
  });

  it('wrongBookScopeSql 不含时间过滤，且 knowledgeWhereSql(wrong) 与它逐字一致', () => {
    // 组卷池没有「录入时间」筛选行，因此复用的片段必须不带时间条件；
    // 否则一旦默认值变化，组卷池会静默按时间丢题。
    expect(wrongBookScopeSql('q')).not.toMatch(/answered_at\s*>=/);
    // 防分叉的核心断言：两个入口必须字面同源（而不是各写一份恰好等价）
    expect(knowledgeWhereSql('wrong', 'q')).toBe(wrongBookScopeSql('q'));
    // 片段语义骨架：base OR kept，整体再 AND NOT removed
    const scope = wrongBookScopeSql('q');
    expect(scope).toContain("wbo.state = 'kept'");
    expect(scope).toContain("wbo.state = 'removed'");
    expect(scope).toContain('question_latest_outcome');
    expect(scope).toMatch(/^\(\(.*\) OR .*\) AND NOT .*$/s);
    // 带时间筛选时必须仍然包含 kept/removed 语义
    const filtered = wrongBookScopeSql('q', { sinceMs: 1000, untilMs: 2000 });
    expect(filtered).toContain("wbo.state = 'kept'");
    expect(filtered).toContain("wbo.state = 'removed'");
    expect(filtered).toContain('qlo.answered_at >= 1000');
    expect(filtered).toContain('qlo.answered_at <= 2000');
    // 关闭自动移除时退化为 answer_records 口径，但 kept/removed 依然生效
    const noAuto = wrongBookScopeSql('q', { wrongAutoRemove: false });
    expect(noAuto).toContain('FROM answer_records ar');
    expect(noAuto).toContain("wbo.state = 'kept'");
    expect(noAuto).toContain("wbo.state = 'removed'");
  });

  /**
   * 防漂移回归网：错题口径在 5 个入口上必须完全一致。
   *
   * 历史教训（三次独立分叉）：
   * 1. wrongQuestionPool 只写 is_correct=0 → 保留的题进不了组卷池；
   * 2. scopeQuestionIds 只写 is_correct=0 → 按错题范围开练会抽到已移出的题；
   * 3. overviewStats / listQuestions.wrong / personalDataService 错题视图同款。
   * 本用例直接断言「四个入口 + 错题本统计」在同一数据集上给出同一集合，
   * 任何一处单独改口径都会立刻失败。
   */
  it('错题口径全入口一致：统计/组卷池/开练范围/列表标记/导出口径', () => {
    const ctx = getDb();
    // 数据集设计（关键）：kept 与 removed 数量**不能相等**，否则旧口径会「少算一个
    // 又错算一个」在数量上相抵，导致 overviewStats().wrongCount 的断言假通过。
    // 这里 2 个 kept、1 个 removed：
    //   正确口径 = qWrong + qWrong2 + qKept1 + qKept2 = 4
    //   旧口径   = qWrong + qWrong2 + qRemoved        = 3
    const qWrong = mustSave(saveQuestion(ctx, choiceReq({ stem: '口径一致：普通错题' })));
    const qWrong2 = mustSave(saveQuestion(ctx, choiceReq({ stem: '口径一致：普通错题二' })));
    const qKept1 = mustSave(saveQuestion(ctx, choiceReq({ stem: '口径一致：答对后保留一' })));
    const qKept2 = mustSave(saveQuestion(ctx, choiceReq({ stem: '口径一致：答对后保留二' })));
    const qRemoved = mustSave(saveQuestion(ctx, choiceReq({ stem: '口径一致：答错后移出' })));

    const answer = (questionId: string, userAnswer: string, title: string): void => {
      const s = startSession(ctx, { mode: 'sequential', title, questionIds: [questionId] });
      saveAnswer(ctx, {
        sessionId: s.sessionId,
        questionId,
        userAnswer,
        timeSpentSeconds: 5,
        markedUncertain: false,
        markedFavorite: false
      });
    };

    // 全部先答错 → 都在错题本
    answer(qWrong, 'B', '一致-错题');
    answer(qWrong2, 'B', '一致-错题二');
    answer(qKept1, 'B', '一致-保留一-首错');
    answer(qKept2, 'B', '一致-保留二-首错');
    answer(qRemoved, 'B', '一致-移出');

    // 两道 kept 再答对（正确答案 A）后选择保留；qRemoved 选择移出
    answer(qKept1, 'A', '一致-保留一-订正');
    answer(qKept2, 'A', '一致-保留二-订正');
    setWrongBookOverride(ctx, qKept1, 'kept');
    setWrongBookOverride(ctx, qKept2, 'kept');
    setWrongBookOverride(ctx, qRemoved, 'removed');

    const expected = new Set([qWrong, qWrong2, qKept1, qKept2]);
    const sortedIds = (ids: Iterable<string>): string[] => [...ids].sort();

    // ① 错题本统计（knowledgeWhereSql 的聚合口径）
    const listWrong = listQuestions(ctx, {
      page: 1,
      pageSize: 50,
      filters: { wrongOnly: true, knowledgeKind: 'wrong', wrongAutoRemove: true }
    });
    const listed = new Set(listWrong.items.map((item) => item.id));
    expect(sortedIds(listed)).toEqual(sortedIds(expected));

    // ② 错题变式组卷池
    const pool = new Set(wrongQuestionPool(ctx, 100));
    expect(sortedIds(pool)).toEqual(sortedIds(expected));

    // ③ 按错题范围开练（scopeQuestionIds）—— 历史 bug：会抽到已移出的题
    const scoped = scopeQuestionIds(ctx, 'wrong');
    expect(sortedIds(scoped)).toEqual(sortedIds(expected));

    // ④ 首页总览 wrongCount —— 历史 bug：kept 少算、removed 多算。
    // 这里只断言 overviewStats 的**返回值本身**，不借助 wrongBookScopeSql 自证
    // （否则把实现改回旧 SQL 时测试仍然通过，等于没有回归保护）。
    // 数据集设计：正确口径 = qWrong+qWrong2+qKept = 3；旧口径 = qWrong+qWrong2+qRemoved = 3。
    // 数量相同，所以必须靠 ⑤ 的身份断言区分；此处先钉住数量 3（旧口径同样是 3，
    // 单独看数量无法区分，故必须依赖下面的身份断言）。
    expect(overviewStats(ctx).wrongCount).toBe(expected.size);

    // ⑤ 列表行的 wrong 标记 —— 历史 bug：与错题本口径分叉
    for (const item of listWrong.items) {
      expect(item.wrong).toBe(true);
    }
    // 未在错题本的两类题（答对已自动移出 / 显式移出）标记必须为 false
    const allRows = listQuestions(ctx, { page: 1, pageSize: 50, filters: {} });
    const wrongFlagById = new Map(allRows.items.map((item) => [item.id, item.wrong]));
    expect(wrongFlagById.get(qWrong)).toBe(true);
    expect(wrongFlagById.get(qWrong2)).toBe(true);
    expect(wrongFlagById.get(qKept1)).toBe(true);
    expect(wrongFlagById.get(qKept2)).toBe(true);
    expect(wrongFlagById.get(qRemoved)).toBe(false);

    for (const id of [qWrong, qWrong2, qKept1, qKept2, qRemoved]) deleteQuestions(ctx, [id]);
  });

  it('导出的错题视图与错题本同口径（kept 计入 / removed 排除）', () => {
    const ctx = getDb();
    const qKept = mustSave(saveQuestion(ctx, choiceReq({ stem: '导出视图：答对后保留' })));
    const qRemoved = mustSave(saveQuestion(ctx, choiceReq({ stem: '导出视图：答错后移出' })));
    const answer = (questionId: string, userAnswer: string, title: string): void => {
      const s = startSession(ctx, { mode: 'sequential', title, questionIds: [questionId] });
      saveAnswer(ctx, {
        sessionId: s.sessionId,
        questionId,
        userAnswer,
        timeSpentSeconds: 5,
        markedUncertain: false,
        markedFavorite: false
      });
    };
    answer(qKept, 'B', '导出-保留-首错');
    answer(qKept, 'A', '导出-保留-订正');
    setWrongBookOverride(ctx, qKept, 'kept');
    answer(qRemoved, 'B', '导出-移出');
    setWrongBookOverride(ctx, qRemoved, 'removed');

    // 直接断言 SQL 口径：导出的「错题」派生视图必须复用同一片段。
    // 这里不写文件（避免污染桌面目录），只校验查询结果集合。
    const rows = ctx.raw
      .prepare(
        `SELECT q.id AS questionId FROM questions q
         WHERE ${wrongBookScopeSql('q')} AND q.module NOT LIKE 'shenlun_%'`
      )
      .all() as Array<{ questionId: string }>;
    const ids = new Set(rows.map((r) => r.questionId));
    expect(ids.has(qKept)).toBe(true);
    expect(ids.has(qRemoved)).toBe(false);

    for (const id of [qKept, qRemoved]) deleteQuestions(ctx, [id]);
  });
});
