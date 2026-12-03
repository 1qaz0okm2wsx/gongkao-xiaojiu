/**
 * tests/catalogAnalytics.test.ts — 考点目录 / 得分分布 / 连续学习（真实 SQLite 集成）。
 *
 * 覆盖三层聚合口径：
 *  1. 考点目录：题量按题库统计，进度与正确率按「每题最近一次作答」（重复刷题不虚增）；
 *  2. 得分分布：只统计已交卷且有作答的场次，按十分档归档并给出本次位置；
 *  3. 连续学习：今日/昨日作答各算一天，中间断档重新计数。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SaveQuestionReq } from '@main/ipc/contract';

vi.mock('electron', () => ({}));

import { closeDb, getDb } from '@main/db/client';
import { ATTEMPTED_SQL } from '@main/db/sql';
import { saveQuestion } from '@main/services/questionService';
import { saveNote } from '@main/services/notesService';
import { finishSession, saveAnswer, startSession } from '@main/services/sessionService';
import {
  knowledgeCounts,
  overviewStats,
  avgTimeByModule,
  recentlyUsedQuestionIds,
  paperSources,
  scoreDistribution,
  subModuleCatalog
} from '@main/services/analytics';
import type { KnowledgeKind } from '@shared/types';

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-catalog-test-'));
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
  stem: string,
  module: SaveQuestionReq['module'],
  subModule: string
): SaveQuestionReq {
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
    source: '考点测试卷',
    year: 2025,
    cognitiveLevel: null,
    material: null,
    groupId: null,
    tags: []
  };
}

describe('考点目录聚合', () => {
  it('题量按题库统计，进度/正确率按每题最近一次作答（重复刷不虚增）', () => {
    const ctx = getDb();
    const q1 = mustSave(saveQuestion(ctx, choiceReq('考点题一', 'verbal', '中心理解')));
    const q2 = mustSave(saveQuestion(ctx, choiceReq('考点题二', 'verbal', '中心理解')));
    mustSave(saveQuestion(ctx, choiceReq('考点题三', 'verbal', '细节判断')));

    // 先答错 q1，再在同一会话重答正确 -> 最近一次为对
    const s = startSession(ctx, {
      mode: 'paper',
      title: '考点目录测试',
      questionIds: [q1, q2],
      paperConfig: undefined,
      durationSeconds: undefined
    });
    saveAnswer(ctx, {
      sessionId: s.sessionId,
      questionId: q1,
      userAnswer: 'B',
      timeSpentSeconds: 30,
      markedUncertain: false,
      markedFavorite: false
    });
    saveAnswer(ctx, {
      sessionId: s.sessionId,
      questionId: q1,
      userAnswer: 'A',
      timeSpentSeconds: 20,
      markedUncertain: false,
      markedFavorite: false
    });
    // q2 只浏览不答（不产生判分记录）
    saveAnswer(ctx, {
      sessionId: s.sessionId,
      questionId: q2,
      userAnswer: null,
      timeSpentSeconds: 10,
      markedUncertain: false,
      markedFavorite: false
    });

    const rows = subModuleCatalog(ctx);
    const target = rows.find((r) => r.module === 'verbal' && r.subModule === '中心理解');
    expect(target).toBeDefined();
    expect(target?.total).toBe(2);
    expect(target?.answered).toBe(1); // q2 未作答不计入进度
    expect(target?.correct).toBe(1); // 取最近一次（答对），不是历史累计
    expect(target?.accuracy).toBe(1);
    expect(target?.status).toBe('good');

    const detail = rows.find((r) => r.module === 'verbal' && r.subModule === '细节判断');
    expect(detail?.total).toBe(1);
    expect(detail?.answered).toBe(0);
    expect(detail?.status).toBe('unpracticed');
  });
});

describe('考点目录：申论主观作答口径', () => {
  it('只有主观作答的考点计为已做但无正确率（不算薄弱）', () => {
    const ctx = getDb();
    const essayId = mustSave(
      saveQuestion(ctx, {
        ...choiceReq('申论概括题：概括材料中的问题', 'shenlun_summary', '归纳概括'),
        type: 'essay',
        options: null,
        correctAnswer: ''
      })
    );
    const s = startSession(ctx, {
      mode: 'paper',
      title: '申论考点测试',
      questionIds: [essayId],
      paperConfig: undefined,
      durationSeconds: undefined
    });
    saveAnswer(ctx, {
      sessionId: s.sessionId,
      questionId: essayId,
      userAnswer: '问题包括：一是资金不足；二是人才流失。',
      timeSpentSeconds: 300,
      markedUncertain: false,
      markedFavorite: false
    });

    const target = subModuleCatalog(ctx).find(
      (r) => r.module === 'shenlun_summary' && r.subModule === '归纳概括'
    );
    expect(target?.answered).toBe(1); // 已作答
    expect(target?.judged).toBe(0); // 无客观判分
    expect(target?.accuracy).toBe(0);
    expect(target?.status).toBe('watch'); // 不能因为"正确率 0"被判成薄弱
  });
});

describe('个人历史得分分布', () => {
  it('只统计已交卷且有作答的场次，按十分档归档并标记本次', () => {
    const ctx = getDb();
    const ids = [
      mustSave(saveQuestion(ctx, choiceReq('分布题一', 'judgment', '图形推理'))),
      mustSave(saveQuestion(ctx, choiceReq('分布题二', 'judgment', '图形推理'))),
      mustSave(saveQuestion(ctx, choiceReq('分布题三', 'judgment', '图形推理')))
    ];

    // 第一场：3 题全对 -> 100 分
    const full = startSession(ctx, {
      mode: 'paper',
      title: '满分场',
      questionIds: ids,
      paperConfig: undefined,
      durationSeconds: undefined
    });
    for (const qid of ids) {
      saveAnswer(ctx, {
        sessionId: full.sessionId,
        questionId: qid,
        userAnswer: 'A',
        timeSpentSeconds: 20,
        markedUncertain: false,
        markedFavorite: false
      });
    }
    finishSession(ctx, full.sessionId);

    // 第二场：3 题只答对 1 题 -> 33.3 分（两题答错；模块权重归一化）
    const partial = startSession(ctx, {
      mode: 'paper',
      title: '部分对',
      questionIds: ids,
      paperConfig: undefined,
      durationSeconds: undefined
    });
    saveAnswer(ctx, {
      sessionId: partial.sessionId,
      questionId: ids[0] ?? '',
      userAnswer: 'A',
      timeSpentSeconds: 20,
      markedUncertain: false,
      markedFavorite: false
    });
    for (const qid of ids.slice(1)) {
      saveAnswer(ctx, {
        sessionId: partial.sessionId,
        questionId: qid,
        userAnswer: 'B',
        timeSpentSeconds: 20,
        markedUncertain: false,
        markedFavorite: false
      });
    }
    finishSession(ctx, partial.sessionId);

    // 未交卷的会话不计入分布
    startSession(ctx, {
      mode: 'paper',
      title: '未交卷',
      questionIds: ids,
      paperConfig: undefined,
      durationSeconds: undefined
    });

    const dist = scoreDistribution(ctx, partial.sessionId);
    expect(dist.total).toBe(2);
    expect(dist.average).toBe(66.7); // (100 + 33.3) / 2，按模块权重归一化
    expect(dist.best).toBe(100);
    expect(dist.current).toBe(33.3);
    expect(dist.buckets.length).toBe(10);
    expect(dist.buckets[3]?.count).toBe(1); // 33 分落在 30–39
    expect(dist.buckets[9]?.count).toBe(1); // 100 分落在 90–100
  });
});

describe('作答口径与浏览记录隔离', () => {
  it('1–2 字主观短答案计入已作答；浏览记录不进今日/连续天数/避重/平均用时', () => {
    const ctx = getDb();
    const before = overviewStats(ctx);
    const q = mustSave(saveQuestion(ctx, choiceReq('短答案主观题', 'verbal', '短答案测试')));
    const s = startSession(ctx, {
      mode: 'sequential',
      title: '短答案与浏览',
      questionIds: [q],
      paperConfig: undefined,
      durationSeconds: undefined
    });
    saveAnswer(ctx, {
      sessionId: s.sessionId,
      questionId: q,
      userAnswer: '是',
      timeSpentSeconds: 10,
      markedUncertain: false,
      markedFavorite: false
    });
    const afterAnswer = overviewStats(ctx);
    expect(afterAnswer.totalAnswers - before.totalAnswers).toBe(1);
    expect(afterAnswer.todayAnswers - before.todayAnswers).toBe(1);

    const browseQ = mustSave(saveQuestion(ctx, choiceReq('仅浏览题', 'verbal', '短答案测试')));
    const s2 = startSession(ctx, {
      mode: 'sequential',
      title: '浏览卷',
      questionIds: [browseQ],
      paperConfig: undefined,
      durationSeconds: undefined
    });
    saveAnswer(ctx, {
      sessionId: s2.sessionId,
      questionId: browseQ,
      userAnswer: null,
      timeSpentSeconds: 90,
      markedUncertain: false,
      markedFavorite: false
    });
    const afterBrowse = overviewStats(ctx);
    expect(afterBrowse.totalAnswers).toBe(afterAnswer.totalAnswers);
    expect(afterBrowse.todayAnswers).toBe(afterAnswer.todayAnswers);
    expect(recentlyUsedQuestionIds(ctx, 7)).not.toContain(browseQ);
    const expected = ctx.raw
      .prepare(
        `SELECT AVG(ar.time_spent_seconds) AS avg_time FROM answer_records ar
         JOIN questions q ON q.id = ar.question_id
         WHERE q.module = 'verbal' AND ${ATTEMPTED_SQL}`
      )
      .get() as { avg_time: number } | undefined;
    expect(avgTimeByModule(ctx)['verbal']).toBe(expected?.avg_time ?? 0);
  });
});

describe('连续学习天数与今日进度', () => {
  it('今天与昨天都有作答 -> streak=2；中间断档重新计数', () => {
    const ctx = getDb();
    // 本用例自带数据，不依赖前两个用例的执行顺序
    const qid = mustSave(saveQuestion(ctx, choiceReq('连续学习题', 'quantitative', '工程问题')));
    const s = startSession(ctx, {
      mode: 'paper',
      title: '连续学习测试',
      questionIds: [qid],
      paperConfig: undefined,
      durationSeconds: undefined
    });
    saveAnswer(ctx, {
      sessionId: s.sessionId,
      questionId: qid,
      userAnswer: 'A',
      timeSpentSeconds: 20,
      markedUncertain: false,
      markedFavorite: false
    });
    finishSession(ctx, s.sessionId);

    const stats = overviewStats(ctx);
    expect(stats.streakDays).toBeGreaterThanOrEqual(1);
    expect(stats.todayAnswers).toBeGreaterThan(0);
    expect(stats.todaySessions).toBeGreaterThanOrEqual(1);

    // 把最新一条作答挪到昨天：今天 + 昨天都有 -> streak=2
    const latest = ctx.raw
      .prepare('SELECT id FROM answer_records ORDER BY answered_at DESC LIMIT 1')
      .get() as { id: string } | undefined;
    expect(latest).toBeDefined();
    if (latest !== undefined) {
      ctx.raw
        .prepare('UPDATE answer_records SET answered_at = ? WHERE id = ?')
        .run(Date.now() - 86_400_000, latest.id);
    }
    expect(overviewStats(ctx).streakDays).toBe(2);
  });
});

describe('错题 / 收藏 / 笔记知识树与真题卷列表', () => {
  const countOf = (
    kind: KnowledgeKind,
    module: string,
    sub: string
  ): number =>
    knowledgeCounts(getDb(), kind).find((r) => r.module === module && r.subModule === sub)?.count ?? 0;

  it('三种口径计数正确；错题订正答对后自动移出', () => {
    const ctx = getDb();
    const q1 = mustSave(saveQuestion(ctx, choiceReq('错题本测试题一', 'judgment', '定义判断-测试')));
    const q2 = mustSave(saveQuestion(ctx, choiceReq('错题本测试题二', 'judgment', '定义判断-测试')));
    const q3 = mustSave(saveQuestion(ctx, choiceReq('错题本测试题三', 'judgment', '类比推理-测试')));
    const s = startSession(ctx, {
      mode: 'paper',
      title: '错题本测试',
      questionIds: [q1, q2, q3],
      paperConfig: undefined,
      durationSeconds: undefined
    });
    // q1 答错；q2 答对并收藏；q3 只写笔记
    saveAnswer(ctx, {
      sessionId: s.sessionId,
      questionId: q1,
      userAnswer: 'B',
      timeSpentSeconds: 20,
      markedUncertain: false,
      markedFavorite: false
    });
    saveAnswer(ctx, {
      sessionId: s.sessionId,
      questionId: q2,
      userAnswer: 'A',
      timeSpentSeconds: 20,
      markedUncertain: false,
      markedFavorite: true
    });
    saveNote(ctx, {
      targetType: 'question',
      targetId: q3,
      title: '类比推理要点',
      contentMarkdown: '二级辨析先看词性'
    });

    expect(countOf('wrong', 'judgment', '定义判断-测试')).toBe(1);
    expect(countOf('favorite', 'judgment', '定义判断-测试')).toBe(1);
    expect(countOf('note', 'judgment', '类比推理-测试')).toBe(1);
    expect(countOf('wrong', 'judgment', '类比推理-测试')).toBe(0);

    // 订正：新会话把 q1 答对 -> 最近一次作答为对，自动移出错题
    const s2 = startSession(ctx, {
      mode: 'paper',
      title: '错题订正',
      questionIds: [q1],
      paperConfig: undefined,
      durationSeconds: undefined
    });
    saveAnswer(ctx, {
      sessionId: s2.sessionId,
      questionId: q1,
      userAnswer: 'A',
      timeSpentSeconds: 20,
      markedUncertain: false,
      markedFavorite: false
    });
    expect(countOf('wrong', 'judgment', '定义判断-测试')).toBe(0);
  });

  it('真题卷列表：按 source 聚合题量 / 模块构成 / 做过次数 / 最高分', () => {
    const ctx = getDb();
    const source = '2024 国考行测（测试卷）';
    const ids = [1, 2, 3].map((i) =>
      mustSave(saveQuestion(ctx, { ...choiceReq(`真题卷测试题${i}`, 'verbal', '逻辑填空-卷'), source }))
    );
    const s = startSession(ctx, {
      mode: 'paper',
      title: `真题卷 · ${source}`,
      questionIds: ids,
      paperConfig: { mode: 'real_paper', source },
      durationSeconds: undefined
    });
    for (const qid of ids) {
      saveAnswer(ctx, {
        sessionId: s.sessionId,
        questionId: qid,
        userAnswer: 'A',
        timeSpentSeconds: 20,
        markedUncertain: false,
        markedFavorite: false
      });
    }
    finishSession(ctx, s.sessionId);

    const paper = paperSources(ctx).find((p) => p.source === source);
    expect(paper?.questionCount).toBe(3);
    expect(paper?.attempts).toBe(1);
    expect(paper?.finishedAttempts).toBe(1);
    expect(paper?.bestScore).toBe(100);
    expect(paper?.lastFinished).toBe(true);
    expect(paper?.moduleCounts['verbal']).toBe(3);
    expect(paper?.avgDifficulty).toBe(3);
  });

  it('真题卷列表：手工来源的地区与图片题数取题库真实值（不写死国考/0）', () => {
    const ctx = getDb();
    const source = '2026 山东事业单位（手工来源测试）';
    const q = mustSave(
      saveQuestion(
        ctx,
        choiceReq(
          '图片题：请观察下图 <img src="data:image/png;base64,AAAA"> 并选择',
          'judgment',
          '图形推理'
        )
      )
    );
    ctx.raw.prepare('UPDATE questions SET source = ?, region = ? WHERE id = ?').run(source, '山东', q);

    const paper = paperSources(ctx).find((p) => p.source === source);
    expect(paper?.region).toBe('山东');
    expect(paper?.imageQuestionCount).toBe(1);
  });
});
