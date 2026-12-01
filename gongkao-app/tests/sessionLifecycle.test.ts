/**
 * tests/sessionLifecycle.test.ts — 练习会话生命周期（真实 SQLite）：
 * - 背题模式：标记持久化 / 交卷不写统计快照 / 不产生作答记录
 * - 练习历史批量删除：级联清作答记录 / 重算「最近一次作答」/ 清理统计快照
 * - 集合开练的四种排序（按模块 / 最近答错 / 错误次数 / 随机）
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SaveQuestionReq } from '@main/ipc/contract';

vi.mock('electron', () => ({}));

import { closeDb, getDb } from '@main/db/client';
import { queryAll, queryOne } from '@main/db/sql';
import { deleteQuestions, saveQuestion } from '@main/services/questionService';
import {
  deleteSessions,
  finishSession,
  getSession,
  listSessions,
  saveAnswer,
  startSession,
  wrongQuestionPool
} from '@main/services/sessionService';
import { orderScopedQuestions, overviewStats, paperSources } from '@main/services/analytics';

let tmpDir: string;
let seq = 0;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-session-test-'));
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

function choiceReq(
  module: SaveQuestionReq['module'],
  stem: string
): SaveQuestionReq {
  seq += 1;
  return {
    id: undefined,
    type: 'single_choice',
    stem: `${stem}-${seq}`,
    options: { A: '甲', B: '乙', C: '丙', D: '丁' },
    correctAnswer: ['A'],
    explanation: '解析略',
    module,
    subModule: '生命周期测试',
    difficulty: 3,
    source: '会话生命周期测试',
    year: 2026,
    cognitiveLevel: 'understand',
    material: null,
    groupId: null,
    tags: []
  };
}

function answer(ctx: ReturnType<typeof getDb>, sessionId: string, questionId: string, userAnswer: string): void {
  saveAnswer(ctx, {
    sessionId,
    questionId,
    userAnswer,
    timeSpentSeconds: 5,
    markedUncertain: false,
    markedFavorite: false
  });
}

describe('交卷用时（暂停扣除）', () => {
  it('totalTimeSeconds 扣除渲染层上报的暂停时长', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, choiceReq('verbal', '暂停用时题')));
    const session = startSession(ctx, {
      mode: 'paper',
      title: '暂停用时测试',
      questionIds: [q]
    });
    // 固定墙钟 10 秒，模拟其中暂停 6 秒
    ctx.raw
      .prepare('UPDATE practice_sessions SET started_at = ? WHERE id = ?')
      .run(Date.now() - 10_000, session.sessionId);
    const finished = finishSession(ctx, session.sessionId, 6_000);
    expect(finished.totalTimeSeconds).toBeGreaterThanOrEqual(3);
    expect(finished.totalTimeSeconds).toBeLessThanOrEqual(5);
    const stored = queryOne<{ total_time_seconds: number }>(
      ctx.raw,
      'SELECT total_time_seconds FROM practice_sessions WHERE id = ?',
      [session.sessionId]
    );
    expect(stored?.total_time_seconds).toBe(finished.totalTimeSeconds);
  });
});

describe('背题模式（真实 SQLite）', () => {
  it('标记持久化；交卷不写统计快照；不产生作答记录', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, choiceReq('verbal', '背题模式题')));

    const study = startSession(ctx, {
      mode: 'paper',
      title: '背题测试',
      questionIds: [q],
      studyMode: true
    });
    expect(getSession(ctx, study.sessionId)?.session.studyMode).toBe(true);

    const listed = listSessions(ctx, 1, 50).items.find((s) => s.id === study.sessionId);
    expect(listed?.studyMode).toBe(true);

    const snapshotsBefore = queryOne<{ c: number }>(
      ctx.raw,
      'SELECT COUNT(*) AS c FROM stats_snapshots WHERE session_id = ?',
      [study.sessionId]
    );
    expect(snapshotsBefore?.c).toBe(0);

    const finished = finishSession(ctx, study.sessionId);
    expect(finished.answeredCount).toBe(0);
    // 背题不计时：不能把浏览墙钟时间写进用时（历史页会对背题显示「—」）
    expect(finished.totalTimeSeconds).toBe(0);
    // 幂等：重复交卷不写第二条快照
    finishSession(ctx, study.sessionId);
    const snapshotAfter = queryOne<{ c: number }>(
      ctx.raw,
      'SELECT COUNT(*) AS c FROM stats_snapshots WHERE session_id = ?',
      [study.sessionId]
    );
    expect(snapshotAfter?.c).toBe(0);
    const recordCount = queryOne<{ c: number }>(
      ctx.raw,
      'SELECT COUNT(*) AS c FROM answer_records WHERE session_id = ?',
      [study.sessionId]
    );
    expect(recordCount?.c).toBe(0);

    // 后端硬防线：背题会话即使被误调 saveAnswer，也不写记录、不判分
    const guarded = saveAnswer(ctx, {
      sessionId: study.sessionId,
      questionId: q,
      userAnswer: 'A',
      timeSpentSeconds: 5,
      markedUncertain: true,
      markedFavorite: true
    });
    expect(guarded.isCorrect).toBeNull();
    const recordAfterGuard = queryOne<{ c: number }>(
      ctx.raw,
      'SELECT COUNT(*) AS c FROM answer_records WHERE session_id = ?',
      [study.sessionId]
    );
    expect(recordAfterGuard?.c).toBe(0);

    // 对照：普通会话交卷会写一条 session_end 快照
    const normal = startSession(ctx, {
      mode: 'paper',
      title: '普通测试',
      questionIds: [q]
    });
    expect(getSession(ctx, normal.sessionId)?.session.studyMode).toBe(false);
    answer(ctx, normal.sessionId, q, 'A');
    finishSession(ctx, normal.sessionId);
    // 重复交卷幂等：第二次不新增快照
    finishSession(ctx, normal.sessionId);
    const normalSnapshot = queryOne<{ c: number }>(
      ctx.raw,
      'SELECT COUNT(*) AS c FROM stats_snapshots WHERE session_id = ?',
      [normal.sessionId]
    );
    expect(normalSnapshot?.c).toBe(1);

    // 空会话（一题未答）交卷不写 0 分快照
    const empty = startSession(ctx, { mode: 'paper', title: '空会话', questionIds: [q] });
    const emptyFinished = finishSession(ctx, empty.sessionId);
    expect(emptyFinished.answeredCount).toBe(0);
    const emptySnapshot = queryOne<{ c: number }>(
      ctx.raw,
      'SELECT COUNT(*) AS c FROM stats_snapshots WHERE session_id = ?',
      [empty.sessionId]
    );
    expect(emptySnapshot?.c).toBe(0);

    deleteSessions(ctx, [study.sessionId, normal.sessionId, empty.sessionId]);
    deleteQuestions(ctx, [q]);
  });
});

describe('练习历史删除（真实 SQLite）', () => {
  it('删除会话级联清作答记录、清理快照，并把「最近一次作答」回退到上一场', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, choiceReq('judgment', '删除回退题')));

    // 第一场：答错（成为错题）
    const first = startSession(ctx, { mode: 'sequential', title: '第一场', questionIds: [q] });
    answer(ctx, first.sessionId, q, 'B');
    finishSession(ctx, first.sessionId);
    expect(wrongQuestionPool(ctx, 100)).toContain(q);

    // 第二场：订正答对 → 错题本应暂时清空
    const second = startSession(ctx, { mode: 'sequential', title: '第二场', questionIds: [q] });
    answer(ctx, second.sessionId, q, 'A');
    finishSession(ctx, second.sessionId);
    expect(wrongQuestionPool(ctx, 100)).not.toContain(q);

    // 删除第二场：最近一次作答应回退到第一场的「答错」
    const deleted = deleteSessions(ctx, [second.sessionId]);
    expect(deleted.deleted).toBe(1);
    expect(wrongQuestionPool(ctx, 100)).toContain(q);
    expect(getSession(ctx, second.sessionId)).toBeNull();
    const secondRecords = queryOne<{ c: number }>(
      ctx.raw,
      'SELECT COUNT(*) AS c FROM answer_records WHERE session_id = ?',
      [second.sessionId]
    );
    expect(secondRecords?.c).toBe(0);
    const secondSnapshots = queryOne<{ c: number }>(
      ctx.raw,
      'SELECT COUNT(*) AS c FROM stats_snapshots WHERE session_id = ?',
      [second.sessionId]
    );
    expect(secondSnapshots?.c).toBe(0);
    // 第一场的记录与快照不受影响
    expect(getSession(ctx, first.sessionId)?.records.length).toBe(1);
    const firstSnapshots = queryOne<{ c: number }>(
      ctx.raw,
      'SELECT COUNT(*) AS c FROM stats_snapshots WHERE session_id = ?',
      [first.sessionId]
    );
    expect(firstSnapshots?.c).toBe(1);

    // 删除第一场（最后一条记录）：物化行应被清除，错题消失
    deleteSessions(ctx, [first.sessionId]);
    expect(wrongQuestionPool(ctx, 100)).not.toContain(q);
    const outcome = queryOne<{ c: number }>(
      ctx.raw,
      'SELECT COUNT(*) AS c FROM question_latest_outcome WHERE question_id = ?',
      [q]
    );
    expect(outcome?.c).toBe(0);

    // 不存在的 id 安全返回 0
    expect(deleteSessions(ctx, ['not-exist']).deleted).toBe(0);

    deleteQuestions(ctx, [q]);
  });

  it('批量删除多场会话（去重 + 计数正确）', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, choiceReq('verbal', '批量删除题')));
    const a = startSession(ctx, { mode: 'sequential', title: '批A', questionIds: [q] });
    const b = startSession(ctx, { mode: 'sequential', title: '批B', questionIds: [q] });
    answer(ctx, a.sessionId, q, 'A');
    answer(ctx, b.sessionId, q, 'B');

    // 草稿纸软引用（app_kv: draft:{sessionId}）也必须随会话删除
    ctx.raw
      .prepare('INSERT INTO app_kv (key, value, updated_at) VALUES (?, ?, ?)')
      .run(`draft:${a.sessionId}`, '{"strokes":[]}', Date.now());

    const res = deleteSessions(ctx, [a.sessionId, b.sessionId, a.sessionId]);
    expect(res.deleted).toBe(2);
    expect(getSession(ctx, a.sessionId)).toBeNull();
    expect(getSession(ctx, b.sessionId)).toBeNull();
    const draft = queryOne<{ c: number }>(
      ctx.raw,
      'SELECT COUNT(*) AS c FROM app_kv WHERE key = ?',
      [`draft:${a.sessionId}`]
    );
    expect(draft?.c).toBe(0);
    expect(wrongQuestionPool(ctx, 100)).not.toContain(q);

    deleteQuestions(ctx, [q]);
  });
});

describe('集合开练排序（真实 SQLite）', () => {
  function seedWrongQuestions(): { verbal: string; quantitative: string; judgment: string } {
    const ctx = getDb();
    const verbal = mustSave(saveQuestion(ctx, choiceReq('verbal', '排序-言语')));
    const quantitative = mustSave(saveQuestion(ctx, choiceReq('quantitative', '排序-数量')));
    const judgment = mustSave(saveQuestion(ctx, choiceReq('judgment', '排序-判断')));

    // verbal 错两次；quantitative 错一次；judgment 尚未作答（不应进入错题集合）
    const s1 = startSession(ctx, { mode: 'sequential', title: '排序1', questionIds: [verbal, quantitative] });
    answer(ctx, s1.sessionId, verbal, 'B');
    answer(ctx, s1.sessionId, quantitative, 'B');
    const s2 = startSession(ctx, { mode: 'sequential', title: '排序2', questionIds: [verbal] });
    answer(ctx, s2.sessionId, verbal, 'C');

    // 手动拉开 answered_at：quantitative 最近答错。recent_wrong 排序读取 answer_records
    // （而不是物化表当前状态），所以两张表都要设置，保证测试与真实数据一致。
    ctx.raw
      .prepare('UPDATE question_latest_outcome SET answered_at = ? WHERE question_id = ?')
      .run(1_000, verbal);
    ctx.raw
      .prepare('UPDATE question_latest_outcome SET answered_at = ? WHERE question_id = ?')
      .run(2_000, quantitative);
    ctx.raw
      .prepare('UPDATE answer_records SET answered_at = ? WHERE question_id = ? AND session_id = ?')
      .run(900, verbal, s1.sessionId);
    ctx.raw
      .prepare('UPDATE answer_records SET answered_at = ? WHERE question_id = ? AND session_id = ?')
      .run(1_000, verbal, s2.sessionId);
    ctx.raw
      .prepare('UPDATE answer_records SET answered_at = ? WHERE question_id = ?')
      .run(2_000, quantitative);
    return { verbal, quantitative, judgment };
  }

  it('按模块 / 最近答错 / 错误次数 / 随机 四种排序口径', () => {
    const ctx = getDb();
    const ids = seedWrongQuestions();
    const rows = [
      { id: ids.verbal, module: 'verbal' as const, createdAt: 1 },
      { id: ids.quantitative, module: 'quantitative' as const, createdAt: 2 },
      { id: ids.judgment, module: 'judgment' as const, createdAt: 3 }
    ];

    // 按模块：verbal → quantitative → judgment
    expect(orderScopedQuestions(ctx, 'wrong', rows, 'module').map((r) => r.id)).toEqual([
      ids.verbal,
      ids.quantitative,
      ids.judgment
    ]);

    // 最近答错：quantitative（answered_at 2000）在 verbal（1000）前
    expect(orderScopedQuestions(ctx, 'wrong', rows, 'recent_wrong').map((r) => r.id)).toEqual([
      ids.quantitative,
      ids.verbal,
      ids.judgment
    ]);

    // 错误次数：verbal 错 2 次在 quantitative 错 1 次前
    expect(orderScopedQuestions(ctx, 'wrong', rows, 'wrong_count').map((r) => r.id)).toEqual([
      ids.verbal,
      ids.quantitative,
      ids.judgment
    ]);

    // 随机：同 seed 可复现，且不丢题
    const randomA = orderScopedQuestions(ctx, 'wrong', rows, 'random', 42).map((r) => r.id);
    const randomB = orderScopedQuestions(ctx, 'wrong', rows, 'random', 42).map((r) => r.id);
    expect(randomA).toEqual(randomB);
    expect([...randomA].sort()).toEqual([...rows.map((r) => r.id)].sort());

    // 非错题集合选错题专属排序时安全退化为模块顺序
    expect(orderScopedQuestions(ctx, 'favorite', rows, 'wrong_count').map((r) => r.id)).toEqual([
      ids.verbal,
      ids.quantitative,
      ids.judgment
    ]);

    // 关闭「订正自动移除」时：已订正的题仍在错题集合里，recent_wrong 必须按「最近一次答错」排序
    const corrected = mustSave(saveQuestion(ctx, choiceReq('judgment', '排序-订正后保留')));
    const s3 = startSession(ctx, { mode: 'sequential', title: '排序3', questionIds: [corrected] });
    answer(ctx, s3.sessionId, corrected, 'B');
    const s4 = startSession(ctx, { mode: 'sequential', title: '排序4', questionIds: [corrected] });
    answer(ctx, s4.sessionId, corrected, 'A');
    ctx.raw
      .prepare('UPDATE answer_records SET answered_at = ? WHERE question_id = ? AND session_id = ?')
      .run(3_000, corrected, s3.sessionId);
    ctx.raw
      .prepare('UPDATE answer_records SET answered_at = ? WHERE question_id = ? AND session_id = ?')
      .run(4_000, corrected, s4.sessionId);
    const withCorrected = [...rows, { id: corrected, module: 'judgment' as const, createdAt: 4 }];
    expect(orderScopedQuestions(ctx, 'wrong', withCorrected, 'recent_wrong').map((r) => r.id)).toEqual([
      corrected,
      ids.quantitative,
      ids.verbal,
      ids.judgment
    ]);

    const all = queryAll<{ id: string }>(ctx.raw, 'SELECT id FROM questions WHERE id IN (?,?,?,?)', [
      ids.verbal,
      ids.quantitative,
      ids.judgment,
      corrected
    ]);
    expect(all.length).toBe(4);
    deleteQuestions(ctx, [ids.verbal, ids.quantitative, ids.judgment, corrected]);
  });
});
describe('背题会话与练习统计隔离（真实 SQLite）', () => {
  it('背题会话不计入首页练习场次与历年试卷「做过几次」', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, choiceReq('verbal', '背题统计隔离题')));
    const source = `背题隔离卷-${Date.now()}`;
    const overviewBefore = overviewStats(ctx).totalSessions;

    // 背题场：带 paper_config.source，但它不是正式练习
    const study = startSession(ctx, {
      mode: 'paper',
      title: '背题统计隔离',
      questionIds: [q],
      studyMode: true,
      paperConfig: { mode: 'real_paper', source }
    });
    finishSession(ctx, study.sessionId);

    let paper = paperSources(ctx).find((p) => p.source === source);
    expect(paper).toBeUndefined(); // 题库里没有该 source 的题 → 不在试卷列表；关键看下面的正常场
    expect(overviewStats(ctx).totalSessions).toBe(overviewBefore);

    // 正式练习场：计入统计
    const normal = startSession(ctx, {
      mode: 'paper',
      title: '正式练习',
      questionIds: [q],
      paperConfig: { mode: 'real_paper', source }
    });
    answer(ctx, normal.sessionId, q, 'A');
    finishSession(ctx, normal.sessionId);
    expect(overviewStats(ctx).totalSessions).toBe(overviewBefore + 1);

    // 让 source 出现在题库中（试卷聚合只统计题库里存在的 source）
    saveQuestion(ctx, {
      ...choiceReq('verbal', '背题统计隔离题2'),
      source
    });
    paper = paperSources(ctx).find((p) => p.source === source);
    expect(paper?.attempts).toBe(1);
    expect(paper?.lastSessionId).toBe(normal.sessionId);
    expect(paper?.lastFinished).toBe(true);
    expect(paper?.bestScore).not.toBeNull();

    deleteSessions(ctx, [study.sessionId, normal.sessionId]);
    deleteQuestions(ctx, [q]);
    // 清理第二道题（题干自动加了序号，按 source 查回）
    const extra = queryAll<{ id: string }>(ctx.raw, 'SELECT id FROM questions WHERE source = ?', [source]);
    for (const row of extra) deleteQuestions(ctx, [row.id]);
  });
});

describe('练习历史筛选（session:list kind / 时间）', () => {
  it('按全部/练习/试卷/背题与开始时间过滤', () => {
    const ctx = getDb();
    const q = mustSave(saveQuestion(ctx, choiceReq('verbal', '历史筛选题')));
    const sequential = startSession(ctx, { mode: 'sequential', title: '筛选-练习', questionIds: [q] });
    const paper = startSession(ctx, { mode: 'paper', title: '筛选-试卷', questionIds: [q] });
    const study = startSession(ctx, {
      mode: 'paper',
      title: '筛选-背题',
      questionIds: [q],
      studyMode: true
    });
    const ids = new Set([sequential.sessionId, paper.sessionId, study.sessionId]);

    const listIds = (filter: Parameters<typeof listSessions>[3]): Set<string> =>
      new Set(
        listSessions(ctx, 1, 200, filter)
          .items.map((s) => s.id)
          .filter((id) => ids.has(id))
      );

    expect(listIds({ kind: 'all' })).toEqual(ids);
    expect(listIds({ kind: 'practice' })).toEqual(new Set([sequential.sessionId]));
    expect(listIds({ kind: 'paper' })).toEqual(new Set([paper.sessionId]));
    expect(listIds({ kind: 'study' })).toEqual(new Set([study.sessionId]));
    // 时间过滤：未来起点 / 过去终点都不应命中
    expect(listIds({ kind: 'all', sinceMs: Date.now() + 60_000 }).size).toBe(0);
    expect(listIds({ kind: 'all', untilMs: Date.now() - 60_000 }).size).toBe(0);
    // 合法的过去起点应命中
    expect(listIds({ kind: 'all', sinceMs: Date.now() - 60_000 })).toEqual(ids);

    deleteSessions(ctx, [sequential.sessionId, paper.sessionId, study.sessionId]);
    deleteQuestions(ctx, [q]);
  });
});
