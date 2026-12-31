/**
 * services/scoring.ts — 按卷面实际结构计算成绩。
 *
 * 为什么不能统一用「答对 / 已答 × 100」：
 * - 行测各卷题量、模块题量不同（130 / 135 题，政治理论 20 题、资料 20/25 题等）；
 *   每题分值并不相等：政治理论 / 常识 0.5 分、言语 / 判断 0.8 分、数量 / 资料 1 分。
 * - 内容包 manifest 的 chapters 已带粉笔卷面 `presetScore`（39 套行测每套合计 100），
 *   这是最接近官方卷面分值的权威数据，必须按「章节分值 ÷ 章节题量」逐题分摊。
 * - 申论没有章节 presetScore，但题干普遍写明「（10分）」「（15分）」；按题干声明分值
 *   计算卷面原始分后统一折算成 100 分制（行测、申论都是 100 分卷）。
 * - 快速练习 / 智能组卷没有固定卷面，按模块权重对本次实际题量归一化后同样折算成 100 分制。
 *
 * 百分制只用于跨卷对比；结果页同时展示「卷面得分 rawEarned / 100」，所有试卷统一 100 分制。
 */
import {
  isSubjectiveQuestionType,
  type ExamModule,
  type PaperChapter,
  type QuestionType
} from '@shared/types';
import type { DbContext } from '@main/db/client';
import { queryAll, queryOne } from '@main/db/sql';

/** 行测模块权重（粉笔预估分口径；仅在没有卷面 presetScore 时使用） */
export const MODULE_SCORE_WEIGHTS: Readonly<Record<ExamModule, number>> = {
  political_theory: 0.5,
  common_knowledge: 0.5,
  verbal: 0.8,
  quantitative: 1,
  judgment: 0.8,
  data_analysis: 1,
  shenlun_summary: 1,
  shenlun_analysis: 1,
  shenlun_countermeasure: 1,
  shenlun_practical_writing: 1,
  shenlun_essay: 1
};

export interface SessionScoreModule {
  module: ExamModule;
  total: number;
  answered: number;
  correct: number;
  /** 该模块客观题满分（未作答也计入，缺考按 0 分） */
  maxScore: number;
  earnedScore: number;
}

export type SessionScoreMethod =
  | 'paper_chapters'
  | 'declared_points'
  | 'shenlun_fixed'
  | 'module_weights'
  | 'mixed';

export interface SessionScoreResult {
  sessionId: string;
  method: SessionScoreMethod;
  /** 百分制成绩：按全部客观题满分归一（未答按 0 分）；无客观判分题、全部未作答、或存在已作答未判分（延期判分未交卷）时为 null */
  percent: number | null;
  /** 卷面原始得分（统一折算为 100 分制） */
  rawEarned: number;
  /** 归一化后的卷面满分（统一 100） */
  rawMax: number;
  /** P2-4：未归一化的原始分值合计（练习为模块权重和；申论为题干声明分之和） */
  rawTotal: number;
  /** 客观题满分（折算到 100 分制；申论主观题不计入百分制分母） */
  objectiveMax: number;
  totalQuestions: number;
  answeredQuestions: number;
  gradedQuestions: number;
  subjectiveQuestions: number;
  modules: SessionScoreModule[];
  explanation: string;
}

interface SessionRow {
  id: string;
  questionIds: string;
  paperId: string | null;
  source: string | null;
}

interface QuestionRow {
  id: string;
  module: ExamModule;
  type: QuestionType;
  stem: string;
}

interface AnswerRow {
  questionId: string;
  isCorrect: number | null;
  userAnswer: string | null;
}

interface PaperRow {
  id: string;
  chapters: string | null;
}

interface PaperQuestionRow {
  questionId: string;
  sectionIndex: number;
}

function parseChapters(raw: string | null): PaperChapter[] {
  if (raw === null || raw.trim() === '') return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      // P2-68：损坏/非数组的 chapters 不再静默降级为模块权重计分
      console.warn('[scoring] papers.chapters 不是数组，章节分值信息不可用，回退模块权重计分');
      return [];
    }
    return parsed
      .filter(
        (item): item is Record<string, unknown> =>
          typeof item === 'object' && item !== null && !Array.isArray(item)
      )
      .map((item) => ({
        name: typeof item['name'] === 'string' ? item['name'] : '',
        questionCount: typeof item['questionCount'] === 'number' ? item['questionCount'] : 0,
        presetScore: typeof item['presetScore'] === 'number' ? item['presetScore'] : undefined
      }))
      .filter((chapter) => chapter.name !== '' && chapter.questionCount > 0);
  } catch (error) {
    // P2-68：chapters JSON 损坏时明确告警，再按无章节分值回退 module_weights
    console.warn(
      `[scoring] papers.chapters JSON 解析失败，回退模块权重计分：${error instanceof Error ? error.message : String(error)}`
    );
    return [];
  }
}

/** 从申论题干中读取「（10分）」/「(15 分)」/「本题20分」 */
export function declaredPointsFromStem(stem: string): number | null {
  const withUnit = /[（(]\s*(\d+(?:\.\d+)?)\s*分\s*[）)]/.exec(stem);
  if (withUnit !== null) {
    const value = Number(withUnit[1]);
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  const inline = /本题\s*(\d+(?:\.\d+)?)\s*分/.exec(stem);
  if (inline !== null) {
    const value = Number(inline[1]);
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  return null;
}

/** 从申论题干提取字数要求（不超过 200 字 / 300 字左右 / 800—1000 字 / 不少于 800 字）。 */
export function wordLimitFromStem(stem: string): number | null {
  const text = stem.replace(/<[^>]+>/g, '');
  const range = /(\d{2,4})\s*[—\-~～至]\s*(\d{2,4})\s*字/.exec(text);
  if (range !== null) {
    const value = Number(range[2]);
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  const patterns = [
    /(?:字数|总字数)[^。；]{0,24}?(\d{2,4})\s*字/,
    /(\d{2,4})\s*字(?:左右|以内|以下)/,
    /(?:不少于|不低于|至少)\s*(\d{2,4})\s*字/,
    /(?:不超过|不多于|最多)\s*(\d{2,4})\s*字/
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match !== null) {
      const value = Number(match[1]);
      if (Number.isFinite(value) && value > 0) return value;
    }
  }
  return null;
}

/**
 * 申论固定 5 题结构：第 1 题 10 分、第 5 题 35 分；中间三题按字数落入
 * 10–15 / 15–20 / 20–25 区间，并保证三题合计 55 分（总分 100）。
 * 返回按题目顺序的 5 个分值。
 */
export function shenlunFixedScores(stems: readonly string[]): number[] | null {
  if (stems.length !== 5) return null;
  const bands: Array<[number, number]> = stems.slice(1, 4).map((stem) => {
    const limit = wordLimitFromStem(stem);
    if (limit === null) return [15, 20];
    if (limit <= 250) return [10, 15];
    if (limit <= 600) return [15, 20];
    return [20, 25];
  });
  const targetTenths = 550;
  let lower = bands.map(([low]) => Math.round(low * 10));
  const upper = bands.map(([, high]) => Math.round(high * 10));
  const lowerSum = lower.reduce((sum, value) => sum + value, 0);
  const upperSum = upper.reduce((sum, value) => sum + value, 0);
  if (lowerSum > targetTenths || upperSum < targetTenths) {
    // 三个区间无法同时满足 55 分时，退回固定 15/20/20（仍保证总分 100）。
    lower = [150, 200, 200];
  } else {
    let remaining = targetTenths - lowerSum;
    while (remaining > 0) {
      const eligible = lower
        .map((score, index) => ({ score, index }))
        .filter(({ score, index }) => score < (upper[index] ?? 0));
      if (eligible.length === 0) break;
      const share = Math.max(1, Math.floor(remaining / eligible.length));
      let progressed = false;
      for (const { index } of eligible) {
        if (remaining <= 0) break;
        const cap = (upper[index] ?? 0) - (lower[index] ?? 0);
        if (cap <= 0) continue;
        const add = Math.min(cap, share, remaining);
        lower[index] = (lower[index] ?? 0) + add;
        remaining -= add;
        progressed = true;
      }
      if (!progressed) break;
    }
  }
  return [10, ...lower.map((value) => Math.round(value) / 10), 35];
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let offset = 0; offset < items.length; offset += size) {
    out.push(items.slice(offset, offset + size));
  }
  return out;
}

function loadSession(ctx: DbContext, sessionId: string): SessionRow | null {
  return (
    queryOne<SessionRow>(
      ctx.raw,
      `SELECT id, question_ids AS questionIds,
              json_extract(paper_config, '$.config.paperId') AS paperId,
              json_extract(paper_config, '$.config.source') AS source
       FROM practice_sessions WHERE id = ?`,
      [sessionId]
    ) ?? null
  );
}

function resolvePaperId(ctx: DbContext, session: SessionRow): string | null {
  if (session.paperId !== null && session.paperId !== '') return session.paperId;
  if (session.source !== null && session.source !== '') {
    const bySource = queryOne<{ id: string }>(
      ctx.raw,
      'SELECT id FROM papers WHERE source = ? LIMIT 1',
      [session.source]
    );
    if (bySource !== undefined) return bySource.id;
  }
  // 旧会话可能没有 paper_config：取该会话题目最常出现的试卷归属。
  const byLink = queryOne<{ paperId: string }>(
    ctx.raw,
    `SELECT pq.paper_id AS paperId
     FROM answer_records ar
     JOIN paper_questions pq ON pq.question_id = ar.question_id
     WHERE ar.session_id = ?
     GROUP BY pq.paper_id
     ORDER BY COUNT(*) DESC LIMIT 1`,
    [session.id]
  );
  return byLink?.paperId ?? null;
}

function loadPaper(ctx: DbContext, paperId: string | null): PaperRow | null {
  if (paperId === null) return null;
  return (
    queryOne<PaperRow>(ctx.raw, 'SELECT id, chapters FROM papers WHERE id = ?', [paperId]) ?? null
  );
}

export function scoreSession(ctx: DbContext, sessionId: string): SessionScoreResult | null {
  const session = loadSession(ctx, sessionId);
  if (session === null) return null;

  let questionIds: string[] = [];
  try {
    const parsed: unknown = JSON.parse(session.questionIds);
    if (Array.isArray(parsed)) {
      questionIds = parsed.filter((item): item is string => typeof item === 'string' && item !== '');
    }
  } catch {
    return null;
  }
  if (questionIds.length === 0) return null;

  const paperId = resolvePaperId(ctx, session);
  const paper = loadPaper(ctx, paperId);
  const chapters = parseChapters(paper?.chapters ?? null);
  const chaptersHaveScores =
    chapters.length > 0 &&
    chapters.every(
      (chapter) => typeof chapter.presetScore === 'number' && chapter.presetScore > 0
    );

  // 题号 -> 章节（只认本套卷的 paper_questions，避免一道题跨卷时串章节）
  const sectionByQuestion = new Map<string, number>();
  if (paperId !== null) {
    for (const part of chunks(questionIds, 400)) {
      const rows = queryAll<PaperQuestionRow>(
        ctx.raw,
        `SELECT question_id AS questionId, section_index AS sectionIndex
         FROM paper_questions WHERE paper_id = ? AND question_id IN (${part
           .map(() => '?')
           .join(',')})`,
        [paperId, ...part]
      );
      for (const row of rows) sectionByQuestion.set(row.questionId, row.sectionIndex);
    }
  }

  const questions: QuestionRow[] = [];
  for (const part of chunks(questionIds, 400)) {
    const rows = queryAll<QuestionRow>(
      ctx.raw,
      `SELECT id, module, type, stem FROM questions WHERE id IN (${part
        .map(() => '?')
        .join(',')})`,
      part
    );
    questions.push(...rows);
  }
  const questionById = new Map(questions.map((question) => [question.id, question]));
  const answers = new Map<string, AnswerRow>();
  for (const row of queryAll<AnswerRow>(
    ctx.raw,
    `SELECT question_id AS questionId, is_correct AS isCorrect, user_answer AS userAnswer
     FROM answer_records WHERE session_id = ?`,
    [sessionId]
  )) {
    answers.set(row.questionId, row);
  }

  const orderedQuestions = questionIds
    .map((id) => questionById.get(id))
    .filter((q): q is QuestionRow => q !== undefined);
  const shenlunFixed =
    orderedQuestions.length === 5 &&
    orderedQuestions.every((q) => isSubjectiveQuestionType(q.type) && q.module.startsWith('shenlun_'))
      ? shenlunFixedScores(orderedQuestions.map((q) => q.stem))
      : null;
  const fixedScoreByQuestion = new Map<string, number>();
  if (shenlunFixed !== null) {
    orderedQuestions.forEach((q, i) => {
      const score = shenlunFixed[i];
      if (score !== undefined) fixedScoreByQuestion.set(q.id, score);
    });
  }

  let currentChapterStart = 0;
  const chapterRemaining = new Map<number, number>();
  chapters.forEach((chapter, index) => chapterRemaining.set(index, chapter.questionCount));
  // P2-68：已被 paper_questions 精确定位的题先占用对应章节名额，兜底游标只消耗真正空缺的题位
  // （旧实现不扣减已定位名额，缺失关联的题会重复占用同一章节的题位）。
  if (chaptersHaveScores) {
    const linkedBySection = new Map<number, number>();
    for (const qid of questionIds) {
      const sectionIndex = sectionByQuestion.get(qid);
      if (sectionIndex === undefined) continue;
      linkedBySection.set(sectionIndex, (linkedBySection.get(sectionIndex) ?? 0) + 1);
    }
    for (const [sectionIndex, linked] of linkedBySection) {
      const remaining = chapterRemaining.get(sectionIndex);
      if (remaining !== undefined) chapterRemaining.set(sectionIndex, Math.max(0, remaining - linked));
    }
  }

  const moduleMap = new Map<ExamModule, SessionScoreModule>();
  let rawEarned = 0;
  let rawMax = 0;
  let objectiveEarned = 0;
  let objectiveMax = 0;
  let objectiveGradedCount = 0;
  let objectivePendingCount = 0;
  let answeredQuestions = 0;
  let gradedQuestions = 0;
  let subjectiveQuestions = 0;
  const methods = new Set<SessionScoreMethod>();

  // 章节起始位置只用于给没有 paper_questions 定位的题兜底（极少见）。
  for (let ordinal = 0; ordinal < questionIds.length; ordinal += 1) {
    const questionId = questionIds[ordinal] ?? '';
    const question = questionById.get(questionId);
    if (question === undefined) continue;

    const answer = answers.get(questionId);
    const answered = answer !== undefined && answer.userAnswer !== null;
    if (answered) answeredQuestions += 1;

    const isSubjective = isSubjectiveQuestionType(question.type);
    let maxScore = 0;
    let method: SessionScoreMethod = 'module_weights';

    const fixedScore = fixedScoreByQuestion.get(questionId);
    if (fixedScore !== undefined) {
      maxScore = fixedScore;
      method = 'shenlun_fixed';
    } else if (chaptersHaveScores) {
      let sectionIndex = sectionByQuestion.get(questionId);
      if (sectionIndex === undefined) {
        // 没有卷面关联时按章节顺序和题量推进（仅作兜底，不猜测具体题号）
        while (
          currentChapterStart < chapters.length &&
          (chapterRemaining.get(currentChapterStart) ?? 0) <= 0
        ) {
          currentChapterStart += 1;
        }
        sectionIndex = Math.min(currentChapterStart, chapters.length - 1);
        const remaining = chapterRemaining.get(sectionIndex);
        if (remaining !== undefined && remaining > 0) {
          chapterRemaining.set(sectionIndex, remaining - 1);
        }
      }
      const chapter = chapters[sectionIndex] ?? chapters[0];
      if (chapter !== undefined && typeof chapter.presetScore === 'number') {
        maxScore = chapter.presetScore / chapter.questionCount;
        method = 'paper_chapters';
      }
    }

    if (maxScore <= 0 && isSubjective) {
      const declared = declaredPointsFromStem(question.stem);
      if (declared !== null) {
        maxScore = declared;
        method = 'declared_points';
      }
    }

    if (maxScore <= 0) {
      maxScore = MODULE_SCORE_WEIGHTS[question.module] ?? 1;
      method = 'module_weights';
    }

    methods.add(method);
    const graded = answer?.isCorrect !== null && answer?.isCorrect !== undefined;
    const correct = answer?.isCorrect === 1;
    const earned = correct ? maxScore : 0;

    rawMax += maxScore;
    rawEarned += earned;
    if (graded) gradedQuestions += 1;
    if (isSubjective) subjectiveQuestions += 1;
    if (!isSubjective) {
      objectiveMax += maxScore;
      if (correct) objectiveEarned += maxScore;
      // F-9：区分「已作答但尚未判分」（延期判分未交卷，is_correct 为 NULL）与「未作答」。
      // 未作答仍按 0 分计入分母（已交卷口径不变）；存在未判分作答时不能把 0 当成真实得分。
      if (graded) objectiveGradedCount += 1;
      else if (answered) objectivePendingCount += 1;
    }

    const module = moduleMap.get(question.module) ?? {
      module: question.module,
      total: 0,
      answered: 0,
      correct: 0,
      maxScore: 0,
      earnedScore: 0
    };
    module.total += 1;
    if (answered) module.answered += 1;
    if (correct) module.correct += 1;
    if (!isSubjective) module.maxScore += maxScore;
    module.earnedScore += earned;
    moduleMap.set(question.module, module);
  }

  // 行测 / 申论都是 100 分卷：先按卷面合计把原始分折算成 100 分制，
  // 再展示「卷面得分 / 100」，避免不同卷面合计不是 100 时口径不一致。
  const rawScale = rawMax > 0 ? 100 / rawMax : 0;
  const round = (value: number): number => Math.round(value * 10) / 10;
  const percent =
    objectiveMax > 0 && objectiveGradedCount > 0 && objectivePendingCount === 0
      ? round((objectiveEarned / objectiveMax) * 100)
      : null;
  // P2-3：混合计分口径的场次（例如真题卷章节分值 + 无章节题回退模块权重）不能只贴其中一个标签
  const method: SessionScoreMethod =
    methods.size > 1
      ? 'mixed'
      : methods.has('shenlun_fixed')
        ? 'shenlun_fixed'
        : methods.has('paper_chapters')
          ? 'paper_chapters'
          : methods.has('declared_points')
            ? 'declared_points'
            : 'module_weights';

  const explanation =
    method === 'mixed'
      ? `混合计分口径（${[...methods].join(' + ')}），各题按实际分值计算后统一折算 100 分制`
      : method === 'shenlun_fixed'
        ? '申论固定 5 题结构：10 / 中间按字数 10-15·15-20·20-25 / 35，合计 100 分'
        : method === 'paper_chapters'
          ? '按试卷章节预设分值逐题分摊（卷面 100 分制）'
          : method === 'declared_points'
            ? '按题干声明分值折算为 100 分制'
            : '按模块权重折算为 100 分制';

  return {
    sessionId,
    method,
    percent,
    rawEarned: round(rawEarned * rawScale),
    rawMax: rawMax > 0 ? 100 : 0,
    rawTotal: round(rawMax),
    objectiveMax: round(objectiveMax * rawScale),
    totalQuestions: questionIds.length,
    answeredQuestions,
    gradedQuestions,
    subjectiveQuestions,
    modules: [...moduleMap.values()].map((module) => ({
      ...module,
      maxScore: round(module.maxScore * rawScale),
      earnedScore: round(module.earnedScore * rawScale)
    })),
    explanation
  };
}
