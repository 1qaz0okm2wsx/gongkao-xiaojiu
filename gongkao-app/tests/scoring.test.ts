/**
 * tests/scoring.test.ts — 成绩计算机制（按卷面实际章节分值 / 题干声明分 / 模块权重）。
 *
 * 关键回归：不同试卷章节题量不同、分值不同，不能统一用「答对/总题数×100」。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { closeDb, getDb, type DbContext } from '@main/db/client';
import {
  declaredPointsFromStem,
  scoreSession,
  shenlunFixedScores,
  wordLimitFromStem
} from '@main/services/scoring';
import { finishSession } from '@main/services/sessionService';

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-scoring-'));
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'scoring.db');
});

afterAll(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  rmSync(tmpDir, { recursive: true, force: true });
});

function insertQuestion(
  ctx: DbContext,
  id: string,
  module: string,
  type = 'single_choice',
  stem = `题目 ${id}`
): void {
  const now = Date.now();
  ctx.raw
    .prepare(
      `INSERT INTO questions (
         id, type, stem, options, correct_answer, explanation, module, sub_module,
         difficulty, source, year, fingerprint, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      type,
      stem,
      JSON.stringify({ A: '甲', B: '乙', C: '丙', D: '丁' }),
      JSON.stringify(['A']),
      '解析',
      module,
      '子模块',
      3,
      '评分测试卷',
      2026,
      `fp-${id}`,
      now,
      now
    );
}

function insertPaper(
  ctx: DbContext,
  id: string,
  chapters: Array<{ name: string; questionCount: number; presetScore?: number }>
): void {
  const now = Date.now();
  ctx.raw
    .prepare(
      `INSERT INTO papers (id, source, year, region, exam_type, variant, difficulty,
         question_count, image_question_count, chapters, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      `评分测试卷 ${id}`,
      2026,
      '国考',
      '国考',
      '测试',
      3,
      chapters.reduce((sum, chapter) => sum + chapter.questionCount, 0),
      0,
      JSON.stringify(chapters),
      now,
      now
    );
}

function insertSession(
  ctx: DbContext,
  id: string,
  questionIds: string[],
  paperId?: string
): void {
  const now = Date.now();
  ctx.raw
    .prepare(
      `INSERT INTO practice_sessions (
         id, mode, title, paper_config, question_ids, started_at, finished_at,
         total_questions, answered_count, correct_count, total_time_seconds
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      paperId === undefined ? 'sequential' : 'paper',
      `评分测试 ${id}`,
      paperId === undefined ? null : JSON.stringify({ config: { paperId, source: `评分测试卷 ${paperId}` } }),
      JSON.stringify(questionIds),
      now,
      now,
      questionIds.length,
      questionIds.length,
      questionIds.length,
      0
    );
}

function insertAnswer(
  ctx: DbContext,
  sessionId: string,
  questionId: string,
  isCorrect: 0 | 1 | null
): void {
  ctx.raw
    .prepare(
      `INSERT INTO answer_records (id, session_id, question_id, user_answer, is_correct, answered_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(`ar-${sessionId}-${questionId}`, sessionId, questionId, 'A', isCorrect, Date.now());
}

describe('卷面章节预设分值', () => {
  it('按每套卷实际章节题量分摊，而不是所有题同分', () => {
    const ctx = getDb();
    insertPaper(ctx, 'paper-a', [
      { name: '言语理解与表达', questionCount: 2, presetScore: 40 },
      { name: '资料分析', questionCount: 3, presetScore: 60 }
    ]);
    ['a1', 'a2'].forEach((id) => insertQuestion(ctx, id, 'verbal'));
    ['a3', 'a4', 'a5'].forEach((id) => insertQuestion(ctx, id, 'data_analysis'));
    const ids = ['a1', 'a2', 'a3', 'a4', 'a5'];
    ids.forEach((id, index) => {
      ctx.raw
        .prepare(
          'INSERT INTO paper_questions (paper_id, question_id, section_index, question_number) VALUES (?, ?, ?, ?)'
        )
        .run('paper-a', id, index < 2 ? 0 : 1, index + 1);
    });
    insertSession(ctx, 'sess-a', ids, 'paper-a');
    insertAnswer(ctx, 'sess-a', 'a1', 1);
    insertAnswer(ctx, 'sess-a', 'a2', 0);
    insertAnswer(ctx, 'sess-a', 'a3', 1);
    // a4 / a5 未作答：卷面分应按全卷 100 分计 0 分，而不是只按已答题算。

    const score = scoreSession(ctx, 'sess-a');
    expect(score).not.toBeNull();
    expect(score?.method).toBe('paper_chapters');
    expect(score?.rawMax).toBe(100);
    expect(score?.rawEarned).toBe(40);
    expect(score?.percent).toBe(40);
    const verbal = score?.modules.find((module) => module.module === 'verbal');
    expect(verbal?.maxScore).toBe(40);
    expect(verbal?.earnedScore).toBe(20);
    const data = score?.modules.find((module) => module.module === 'data_analysis');
    expect(data?.maxScore).toBe(60);
    expect(data?.earnedScore).toBe(20);
  });

  it('同模块但章节题量不同的另一套卷，每题分值随章节变化', () => {
    const ctx = getDb();
    insertPaper(ctx, 'paper-b', [
      { name: '言语理解与表达', questionCount: 1, presetScore: 30 },
      { name: '数量关系', questionCount: 4, presetScore: 70 }
    ]);
    insertQuestion(ctx, 'b1', 'verbal');
    ['b2', 'b3', 'b4', 'b5'].forEach((id) => insertQuestion(ctx, id, 'quantitative'));
    const ids = ['b1', 'b2', 'b3', 'b4', 'b5'];
    ids.forEach((id, index) => {
      ctx.raw
        .prepare(
          'INSERT INTO paper_questions (paper_id, question_id, section_index, question_number) VALUES (?, ?, ?, ?)'
        )
        .run('paper-b', id, index === 0 ? 0 : 1, index + 1);
    });
    insertSession(ctx, 'sess-b', ids, 'paper-b');
    insertAnswer(ctx, 'sess-b', 'b2', 1); // 数量关系 70/4=17.5 分

    const score = scoreSession(ctx, 'sess-b');
    expect(score?.rawMax).toBe(100);
    expect(score?.rawEarned).toBe(17.5);
    expect(score?.percent).toBe(17.5);
    expect(score?.modules.find((module) => module.module === 'quantitative')?.maxScore).toBe(70);
  });
});

describe('申论题干声明分', () => {
  it('从「（10分）」提取分值，并统一折算为 100 分制', () => {
    expect(declaredPointsFromStem('请概括……（10分）')).toBe(10);
    expect(declaredPointsFromStem('本题15分，请作答')).toBe(15);
    expect(declaredPointsFromStem('没有分值')).toBeNull();

    const ctx = getDb();
    insertQuestion(ctx, 'e1', 'shenlun_summary', 'essay', '概括题（10分）');
    insertQuestion(ctx, 'e2', 'shenlun_essay', 'essay', '作文题（20分）');
    insertSession(ctx, 'sess-e', ['e1', 'e2']);
    const score = scoreSession(ctx, 'sess-e');
    expect(score?.method).toBe('declared_points');
    // 行测、申论都是 100 分卷：10 + 20 分按卷面合计折算为 100 分制。
    expect(score?.rawMax).toBe(100);
    expect(score?.rawEarned).toBe(0);
    expect(score?.percent).toBeNull();
    expect(score?.subjectiveQuestions).toBe(2);
  });
});

describe('subjective 主观题', () => {
  it('不计入客观题分母，纯主观场次 percent 为 null', () => {
    const ctx = getDb();
    insertQuestion(ctx, 'sub1', 'shenlun_summary', 'subjective', '概括题（10分）');
    insertSession(ctx, 'sess-sub', ['sub1']);

    const score = scoreSession(ctx, 'sess-sub');
    expect(score?.method).toBe('declared_points');
    expect(score?.rawMax).toBe(100);
    expect(score?.objectiveMax).toBe(0);
    expect(score?.percent).toBeNull();
    expect(score?.subjectiveQuestions).toBe(1);
  });
});

describe('交卷快照计分口径', () => {
  it('stats_snapshots.session_score 与结果页 scoreSession 使用同一套权重算法', () => {
    const ctx = getDb();
    insertQuestion(ctx, 'snap1', 'verbal');
    insertQuestion(ctx, 'snap2', 'quantitative');
    insertSession(ctx, 'sess-snapshot', ['snap1', 'snap2']);
    insertAnswer(ctx, 'sess-snapshot', 'snap1', 1);
    insertAnswer(ctx, 'sess-snapshot', 'snap2', 0);

    const detailed = scoreSession(ctx, 'sess-snapshot');
    expect(detailed?.percent).toBe(44.4);
    finishSession(ctx, 'sess-snapshot');
    const snapshot = ctx.raw
      .prepare(
        "SELECT session_score AS score FROM stats_snapshots WHERE session_id = 'sess-snapshot' ORDER BY captured_at DESC LIMIT 1"
      )
      .get() as { score: number } | undefined;
    expect(snapshot?.score).toBe(44.4);
  });
});

describe('无固定卷面的练习', () => {
  it('按本次实际模块权重归一化，题量不同也不会把每道题当 1 分', () => {
    const ctx = getDb();
    insertQuestion(ctx, 'p1', 'verbal');
    insertQuestion(ctx, 'p2', 'quantitative');
    insertSession(ctx, 'sess-p', ['p1', 'p2']);
    insertAnswer(ctx, 'sess-p', 'p1', 1);

    const score = scoreSession(ctx, 'sess-p');
    expect(score?.method).toBe('module_weights');
    // 原始权重 0.8 / 1.8，折算成 100 分制后约为 44.4 分。
    expect(score?.objectiveMax).toBe(100);
    expect(score?.rawMax).toBe(100);
    expect(score?.rawEarned).toBe(44.4);
    expect(score?.percent).toBe(44.4);
  });
});


describe('申论固定 5 题分值结构', () => {
  it('第 1 题 10 分、第 5 题 35 分，中间按字数落在区间且总分 100', () => {
    const stems = [
      '请概括材料的主要内容。（10分）要求：字数不超过200字。',
      '请分析问题原因。要求：字数不超过200字。',
      '请提出对策。要求：字数不超过500字。',
      '请撰写一份公文。要求：字数不超过800字。',
      '请写一篇议论文。（35分）要求：总字数800—1000字。'
    ];
    const scores = shenlunFixedScores(stems);
    expect(scores).not.toBeNull();
    expect(scores?.length).toBe(5);
    expect(scores?.[0]).toBe(10);
    expect(scores?.[4]).toBe(35);
    const total = (scores ?? []).reduce((sum, value) => sum + value, 0);
    expect(total).toBe(100);
    // 中间三题在各自区间内
    expect(scores?.[1]).toBeGreaterThanOrEqual(10);
    expect(scores?.[1]).toBeLessThanOrEqual(15);
    expect(scores?.[2]).toBeGreaterThanOrEqual(15);
    expect(scores?.[2]).toBeLessThanOrEqual(20);
    expect(scores?.[3]).toBeGreaterThanOrEqual(20);
    expect(scores?.[3]).toBeLessThanOrEqual(25);
  });

  it('从题干提取字数要求', () => {
    expect(wordLimitFromStem('字数不超过200字')).toBe(200);
    expect(wordLimitFromStem('300字左右')).toBe(300);
    expect(wordLimitFromStem('800—1000字')).toBe(1000);
    expect(wordLimitFromStem('不少于800字')).toBe(800);
  });

  it('非 5 题不套用固定结构', () => {
    expect(shenlunFixedScores(['a', 'b', 'c'])).toBeNull();
  });
});


describe('申论固定结构接入 scoreSession', () => {
  it('5 道主观题使用 shenlun_fixed，卷面满分 100', () => {
    const ctx = getDb();
    const ids = ['sl1', 'sl2', 'sl3', 'sl4', 'sl5'];
    const stems = [
      '概括材料。（10分）字数不超过200字。',
      '分析原因。字数不超过200字。',
      '提出对策。字数不超过500字。',
      '撰写公文。字数不超过800字。',
      '写议论文。（35分）总字数800—1000字。'
    ];
    ids.forEach((id, i) =>
      insertQuestion(ctx, id, 'shenlun_summary', 'subjective', stems[i])
    );
    insertSession(ctx, 'sess-sl', ids);
    const score = scoreSession(ctx, 'sess-sl');
    expect(score).not.toBeNull();
    expect(score?.method).toBe('shenlun_fixed');
    expect(score?.rawMax).toBe(100);
    expect(score?.subjectiveQuestions).toBe(5);
    expect(score?.percent).toBeNull();
  });
});

describe('P2-68 章节 JSON 损坏告警与兜底题位扣减', () => {
  it('chapters JSON 损坏：告警明确并回退 module_weights', () => {
    const ctx = getDb();
    insertPaper(ctx, 'paper-bad-chapters', [
      { name: '言语理解与表达', questionCount: 1, presetScore: 100 }
    ]);
    ctx.raw
      .prepare('UPDATE papers SET chapters = ? WHERE id = ?')
      .run('{broken json', 'paper-bad-chapters');
    insertQuestion(ctx, 'bad1', 'verbal');
    ctx.raw
      .prepare(
        'INSERT INTO paper_questions (paper_id, question_id, section_index, question_number) VALUES (?, ?, 0, 1)'
      )
      .run('paper-bad-chapters', 'bad1');
    insertSession(ctx, 'sess-bad', ['bad1'], 'paper-bad-chapters');
    insertAnswer(ctx, 'sess-bad', 'bad1', 1);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const score = scoreSession(ctx, 'sess-bad');
      expect(score).not.toBeNull();
      expect(score?.method).toBe('module_weights');
      expect(
        warnSpy.mock.calls.some((args) => String(args[0]).includes('chapters JSON 解析失败'))
      ).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('缺 paper_questions 关联的题只消耗剩余章节名额（不重复占用已定位题的章节）', () => {
    const ctx = getDb();
    insertPaper(ctx, 'paper-fallback', [
      { name: '数量关系', questionCount: 1, presetScore: 10 },
      { name: '言语理解与表达', questionCount: 2, presetScore: 90 }
    ]);
    insertQuestion(ctx, 'fb1', 'quantitative');
    insertQuestion(ctx, 'fb2', 'verbal');
    insertQuestion(ctx, 'fb3', 'verbal');
    // fb1 精确定位到章节 0；fb2 故意缺关联；fb3 精确定位到章节 1（题号 3）
    ctx.raw
      .prepare(
        'INSERT INTO paper_questions (paper_id, question_id, section_index, question_number) VALUES (?, ?, 0, 1)'
      )
      .run('paper-fallback', 'fb1');
    ctx.raw
      .prepare(
        'INSERT INTO paper_questions (paper_id, question_id, section_index, question_number) VALUES (?, ?, 1, 3)'
      )
      .run('paper-fallback', 'fb3');
    insertSession(ctx, 'sess-fallback', ['fb1', 'fb2', 'fb3'], 'paper-fallback');
    insertAnswer(ctx, 'sess-fallback', 'fb2', 1);

    const score = scoreSession(ctx, 'sess-fallback');
    expect(score).not.toBeNull();
    expect(score?.method).toBe('paper_chapters');
    expect(score?.rawMax).toBe(100);
    // fb2 只能落到章节 1（90/2 = 45 分），不能再占章节 0 的 10 分名额
    expect(score?.rawEarned).toBe(45);
    const verbal = score?.modules.find((module) => module.module === 'verbal');
    expect(verbal?.maxScore).toBe(90);
    expect(verbal?.earnedScore).toBe(45);
  });
});
