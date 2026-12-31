/**
 * services/analytics.ts — 学习分析数据聚合层（提示词 6）。
 *
 * 全部统计在主进程完成：模块正确率、平均用时、用时标准差、趋势、
 * 错因分布、知识点热力、能力雷达、总览。
 * 纯函数（classifyPriority / stdDev / buildRadar）单独导出便于单元测试。
 */
import type {
  ErrorDistributionItem,
  ErrorDistScope,
  ExamModule,
  KnowledgeCountRow,
  KnowledgeKind,
  ModuleSummary,
  ModuleTrendPoint,
  OverviewStats,
  PaperChapter,
  PaperSourceSummary,
  RadarDimension,
  ScoreBucket,
  ScoreDistribution,
  ScopeOrder,
  SubModuleCatalogRow,
  SubModuleHeatRow,
  SubModuleStatus,
  TagHeatRow,
  WeakPriority
} from '@shared/types';
import { EXAM_MODULE_LABELS, EXAM_MODULES } from '@shared/types';
import {
  WATCH_ACCURACY_THRESHOLD,
  WEAK_ACCURACY_THRESHOLD,
  SLOW_TIME_FACTOR
} from '@shared/constants';
import type { DbContext } from '@main/db/client';
import { ATTEMPTED_SQL, queryAll, queryOne } from '@main/db/sql';
import { mulberry32, seededShuffle } from './random';
import { scoreSession } from './scoring';

/* ============================== 纯函数（可单测） ============================== */

/** 总体标准差（除以 N）；样本不足 2 个时返回 0 */
export function stdDev(values: readonly number[]): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  const variance = values.reduce((s, v) => s + (v - mean) * (v - mean), 0) / values.length;
  return Math.sqrt(Math.max(0, variance));
}

/**
 * 薄弱优先级分类（提示词 6）：
 * - high：正确率 < 60% 且平均用时高于全局平均
 * - medium：正确率 60%–75%，或用时明显高于全局（> 1.3 倍）
 * - low：其余
 */
export function classifyPriority(
  accuracy: number,
  avgTime: number,
  globalAvgTime: number
): WeakPriority {
  if (accuracy < WEAK_ACCURACY_THRESHOLD && avgTime > globalAvgTime) return 'high';
  if (
    (accuracy >= WEAK_ACCURACY_THRESHOLD && accuracy < WATCH_ACCURACY_THRESHOLD) ||
    (avgTime > globalAvgTime * SLOW_TIME_FACTOR && globalAvgTime > 0)
  ) {
    return 'medium';
  }
  return 'low';
}

function globalAverageTime(summaries: readonly ModuleSummary[]): number {
  let totalAnswered = 0;
  let weighted = 0;
  for (const s of summaries) {
    totalAnswered += s.answered;
    weighted += s.avgTime * s.answered;
  }
  return totalAnswered > 0 ? weighted / totalAnswered : 0;
}

/** 由模块摘要构建能力雷达维度（提示词 6：各模块正确率 + 用时效率 + 稳定度） */
export function buildRadar(summaries: readonly ModuleSummary[]): RadarDimension[] {
  const dims: RadarDimension[] = [];
  let unstableSum = 0;
  let unstableCount = 0;
  const globalAvg = globalAverageTime(summaries);
  for (const s of summaries) {
    if (s.answered === 0) continue;
    dims.push({
      label: EXAM_MODULE_LABELS[s.module],
      value: Math.round(s.accuracy * 100)
    });
    if (s.avgTime > 0) {
      // 用时效率 = 全局平均用时 / 模块平均用时（上限 100）
      const eff = globalAvg > 0 ? Math.min(100, Math.round((globalAvg / s.avgTime) * 100)) : 50;
      dims.push({ label: `${EXAM_MODULE_LABELS[s.module]}·用时效率`, value: eff });
      // 不稳定度 = 用时变异系数（CV），转成 0–100 的“稳定度”
      const cv = s.timeStd / s.avgTime;
      unstableSum += Math.min(1, cv);
      unstableCount += 1;
    }
  }
  dims.push({
    label: '整体稳定度',
    value:
      unstableCount > 0 ? Math.max(0, Math.round((1 - unstableSum / unstableCount) * 100)) : 100
  });
  return dims;
}

/* ============================== SQL 聚合 ============================== */

interface TrendAggRow {
  module: string;
  week: string;
  answered: number;
  correct: number;
}

interface ErrorAggRow {
  tag: string;
  count: number;
}

interface HeatAggRow {
  module: string;
  sub_module: string;
  answered: number;
  correct: number;
}

interface CountRow {
  c: number;
}

interface SumRow {
  c: number;
  correct: number | null;
  judged?: number | null;
}

interface AvgTimeRow {
  module: string;
  avg_time: number | null;
}

interface QuestionIdRow {
  question_id: string;
}

const DAY_MS = 86_400_000;

function cutoffFor(days: number | undefined): number {
  return days !== undefined && days > 0 ? Date.now() - days * DAY_MS : 0;
}

  // 模块摘要（正确率 / 平均用时 / 用时标准差 / 趋势 / 优先级）
  // P2-27：本表是「已判分记录」的正确率统计（is_correct IS NOT NULL），与答题卡的
  // answeredCount（RAW_ATTEMPTED_SQL，含未判分的主观题/延期判分真题）口径有意不同：
  // 未判分记录没有对错，计入会把正确率算错；界面按 answered 区分「未作答」与 0%。
function localDayKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function moduleSummary(ctx: DbContext, days: number | undefined): ModuleSummary[] {
  const cutoff = cutoffFor(days);
  const useRollup = cutoff === 0;
  // Q-4：按「本地自然日 + 模块」日粒度汇总表 module_daily_stats 聚合（触发器维护），
  // 不再每次扫描全量 answer_records JOIN questions；均值/总体标准差由和式精确还原：
  // avg = sum_time/time_count，var = sum_sq/time_count - avg²。
  // days 筛选保留精确边界：cutoff 所在日走原始记录（>= cutoff 且 < 次日 0 点），之后整日走汇总表。
  const aggRows = useRollup
    ? queryAll<{
        module: string;
        answered: number;
        correct: number | null;
        avg_time: number | null;
        time_std: number | null;
      }>(
        ctx.raw,
        `SELECT module,
                SUM(answered) AS answered,
                SUM(correct) AS correct,
                CASE WHEN SUM(time_count) > 0 THEN SUM(sum_time) / SUM(time_count) ELSE 0 END AS avg_time,
                SQRT(MAX(0, CASE WHEN SUM(time_count) > 0
                  THEN SUM(sum_sq) / SUM(time_count)
                       - (SUM(sum_time) / SUM(time_count)) * (SUM(sum_time) / SUM(time_count))
                  ELSE 0 END)) AS time_std
         FROM module_daily_stats
         GROUP BY module
         HAVING SUM(answered) > 0`,
        []
      )
    : (() => {
        const cutoffDate = new Date(cutoff);
        const cutoffDay = localDayKey(cutoffDate);
        const nextDayStart = new Date(
          cutoffDate.getFullYear(),
          cutoffDate.getMonth(),
          cutoffDate.getDate() + 1
        ).getTime();
        return queryAll<{
          module: string;
          answered: number;
          correct: number | null;
          avg_time: number | null;
          time_std: number | null;
        }>(
          ctx.raw,
          `SELECT module,
                  SUM(answered) AS answered,
                  SUM(correct) AS correct,
                  CASE WHEN SUM(time_count) > 0 THEN SUM(sum_time) / SUM(time_count) ELSE 0 END AS avg_time,
                  SQRT(MAX(0, CASE WHEN SUM(time_count) > 0
                    THEN SUM(sum_sq) / SUM(time_count)
                         - (SUM(sum_time) / SUM(time_count)) * (SUM(sum_time) / SUM(time_count))
                    ELSE 0 END)) AS time_std
           FROM (
             SELECT module, answered, correct, time_count, sum_time, sum_sq
             FROM module_daily_stats WHERE day > ?
             UNION ALL
             SELECT q.module AS module,
                    COUNT(*) AS answered,
                    SUM(ar.is_correct) AS correct,
                    SUM(CASE WHEN ar.time_spent_seconds IS NOT NULL THEN 1 ELSE 0 END) AS time_count,
                    COALESCE(SUM(ar.time_spent_seconds), 0) AS sum_time,
                    COALESCE(SUM(ar.time_spent_seconds * ar.time_spent_seconds), 0) AS sum_sq
             FROM answer_records ar JOIN questions q ON q.id = ar.question_id
             WHERE ar.answered_at >= ? AND ar.answered_at < ? AND ar.is_correct IS NOT NULL
             GROUP BY q.module
           )
           GROUP BY module
           HAVING SUM(answered) > 0`,
          [cutoffDay, cutoff, nextDayStart]
        );
      })();

  // 趋势按周聚合（同一周合并为 1 点，长期使用不再无限增长；点数仍设上限双保险）
  const trendRows = useRollup
    ? queryAll<TrendAggRow>(
        ctx.raw,
        `SELECT module,
                date(day, 'weekday 0', '-6 days') AS week,
                SUM(answered) AS answered,
                SUM(correct) AS correct
         FROM module_daily_stats
         WHERE answered > 0
         GROUP BY module, week ORDER BY week ASC`,
        []
      )
    : (() => {
        const cutoffDate = new Date(cutoff);
        const cutoffDay = localDayKey(cutoffDate);
        const nextDayStart = new Date(
          cutoffDate.getFullYear(),
          cutoffDate.getMonth(),
          cutoffDate.getDate() + 1
        ).getTime();
        return queryAll<TrendAggRow>(
          ctx.raw,
          `SELECT module,
                  date(day, 'weekday 0', '-6 days') AS week,
                  SUM(answered) AS answered,
                  SUM(correct) AS correct
           FROM (
             SELECT day, module, answered, correct
             FROM module_daily_stats
             WHERE day > ? AND answered > 0
             UNION ALL
             SELECT strftime('%Y-%m-%d', ar.answered_at / 1000, 'unixepoch', 'localtime') AS day,
                    q.module AS module, 1 AS answered, ar.is_correct AS correct
             FROM answer_records ar JOIN questions q ON q.id = ar.question_id
             WHERE ar.answered_at >= ? AND ar.answered_at < ? AND ar.is_correct IS NOT NULL
           )
           GROUP BY module, week ORDER BY week ASC`,
          [cutoffDay, cutoff, nextDayStart]
        );
      })();

  // 按模块聚合（此时只有一行/模块，不再持有时间数组）
  const byModule = new Map<
    string,
    { avgTime: number; timeStd: number; correct: number; answered: number }
  >();
  for (const row of aggRows) {
    byModule.set(row.module, {
      avgTime: row.avg_time ?? 0,
      timeStd: row.time_std ?? 0,
      correct: row.correct ?? 0,
      answered: row.answered
    });
  }

  const globalAvgTime = globalAverageTimeCompat(byModule);

  // 趋势按模块分组（每周 1 点，date 为该周周一；最多保留最近 26 周）
  const TREND_MAX_POINTS = 26;
  const trendByModule = new Map<string, ModuleTrendPoint[]>();
  for (const row of trendRows) {
    const list = trendByModule.get(row.module) ?? [];
    list.push({
      date: row.week,
      accuracy: row.answered > 0 ? row.correct / row.answered : 0
    });
    trendByModule.set(row.module, list.length > TREND_MAX_POINTS ? list.slice(-TREND_MAX_POINTS) : list);
  }

  const summaries: ModuleSummary[] = [];
  for (const module of EXAM_MODULES) {
    const entry = byModule.get(module);
    const trend = trendByModule.get(module) ?? [];
    if (entry === undefined || entry.answered === 0) {
      summaries.push({
        module,
        accuracy: 0,
        answered: 0,
        correct: 0,
        avgTime: 0,
        timeStd: 0,
        trend: [],
        priority: 'low'
      });
      continue;
    }
    const accuracy = entry.correct / entry.answered;
    const avgTime = entry.avgTime;
    summaries.push({
      module,
      accuracy,
      answered: entry.answered,
      correct: entry.correct,
      avgTime,
      timeStd: entry.timeStd,
      trend,
      priority: classifyPriority(accuracy, avgTime, globalAvgTime)
    });
  }
  return summaries;
}

function globalAverageTimeCompat(
  byModule: ReadonlyMap<string, { avgTime: number; timeStd: number; correct: number; answered: number }>
): number {
  let totalAnswered = 0;
  let weighted = 0;
  for (const entry of byModule.values()) {
    totalAnswered += entry.answered;
    weighted += entry.avgTime * entry.answered;
  }
  return totalAnswered > 0 ? weighted / totalAnswered : 0;
}

/**
 * 错因分布（双视角）：wrong=真实错题（is_correct=0）；lucky=蒙对标记（用户自标"蒙对"，
 * 含答对但没把握的题——粉笔复盘同款视角）；all=两者合并。蒙对题也是薄弱点信号。
 *
 * lucky 必须同时限定 `is_correct = 1`：UI 侧 PracticePage.tsx:558-559 对**答对**的题只允许
 * 选「蒙对」，但对**答错**的题允许选全部标签（含「蒙对」）。若只按标签过滤，答错且标了
 * 「蒙对」的记录会被计入「蒙对」视角，而「蒙对 = 答对但没把握」的语义并不成立——
 * 答错题已经由 wrong 视角统计，同一题不该在两个视角里重复出现。
 */
export function errorDistribution(
  ctx: DbContext,
  days: number | undefined,
  scope: ErrorDistScope = 'all'
): ErrorDistributionItem[] {
  const cutoff = cutoffFor(days);
  // is_correct 为 NULL（主观题/未判分）时两种视角都不计入：lucky 要求明确答对，
  // wrong 要求明确答错，避免把未判分记录算进任一视角。
  const scopeCond =
    scope === 'wrong'
      ? 'is_correct = 0'
      : scope === 'lucky'
        ? "is_correct = 1 AND error_reason_tag = '蒙对'"
        : "is_correct = 0 OR (is_correct = 1 AND error_reason_tag = '蒙对')";
  const rows = queryAll<ErrorAggRow>(
    ctx.raw,
    `SELECT error_reason_tag AS tag, COUNT(*) AS count
     FROM answer_records
     WHERE answered_at >= ? AND error_reason_tag IS NOT NULL
       AND (${scopeCond})
     GROUP BY error_reason_tag ORDER BY count DESC`,
    [cutoff]
  );
  return rows.map((r) => ({ tag: r.tag, count: r.count }));
}

/** 知识点热力矩阵：行 = 模块，列 = 知识点（含答题数为 0 的知识点，前端可过滤） */
export function subModuleHeatmap(ctx: DbContext, days: number | undefined): SubModuleHeatRow[] {
  const cutoff = cutoffFor(days);

  const aggRows = queryAll<HeatAggRow>(
    ctx.raw,
    `SELECT q.module AS module, q.sub_module AS sub_module,
            COUNT(*) AS answered, SUM(ar.is_correct) AS correct
     FROM answer_records ar JOIN questions q ON q.id = ar.question_id
     WHERE ar.answered_at >= ? AND ar.is_correct IS NOT NULL AND q.sub_module != ''
     GROUP BY q.module, q.sub_module`,
    [cutoff]
  );

  const bankRows = queryAll<HeatAggRow>(
    ctx.raw,
    `SELECT module AS module, sub_module AS sub_module, 0 AS answered, 0 AS correct
     FROM questions WHERE sub_module != ''
     GROUP BY module, sub_module`
  );

  const byModule = new Map<string, Map<string, { answered: number; correct: number }>>();
  const cell = (module: string, subModule: string): { answered: number; correct: number } => {
    const group = byModule.get(module) ?? new Map<string, { answered: number; correct: number }>();
    const item = group.get(subModule) ?? { answered: 0, correct: 0 };
    group.set(subModule, item);
    byModule.set(module, group);
    return item;
  };
  for (const r of aggRows) {
    const item = cell(r.module, r.sub_module);
    item.answered = r.answered;
    item.correct = r.correct;
  }
  for (const r of bankRows) cell(r.module, r.sub_module);

  const rows: SubModuleHeatRow[] = [];
  for (const module of EXAM_MODULES) {
    const group = byModule.get(module);
    if (group === undefined) continue;
    const cells = [...group.entries()]
      .map(([subModule, item]) => ({
        subModule,
        accuracy: item.answered > 0 ? item.correct / item.answered : 0,
        answered: item.answered
      }))
      .sort((a, b) => a.subModule.localeCompare(b.subModule));
    rows.push({ module, cells });
  }
  return rows;
}

/**
 * F19-9：标签热力 —— 规格要求「知识点热力：sub_module / tags 聚合」。
 * 按题目标签（question_tags → tags）聚合作答记录；未作答的标签也返回（answered=0），便于前端提示。
 */
export function tagHeatmap(ctx: DbContext, days: number | undefined): TagHeatRow[] {
  const cutoff = cutoffFor(days);
  const rows = queryAll<{ tag: string; answered: number; correct: number }>(
    ctx.raw,
    `SELECT t.name AS tag, COUNT(ar.id) AS answered,
            COALESCE(SUM(ar.is_correct), 0) AS correct
     FROM tags t
     LEFT JOIN question_tags qt ON qt.tag_id = t.id
     LEFT JOIN answer_records ar ON ar.question_id = qt.question_id
       AND ar.answered_at >= ? AND ar.is_correct IS NOT NULL
     GROUP BY t.id, t.name
     ORDER BY answered DESC, tag ASC`,
    [cutoff]
  );
  return rows.map((r) => ({
    tag: r.tag,
    answered: r.answered,
    correct: r.correct,
    accuracy: r.answered > 0 ? r.correct / r.answered : 0
  }));
}

/* ============================== 专题题库口径 ============================== */

/**
 * 专题题库 = 不属于任何历年试卷的题目。
 * 历年试卷题目通过 paper_questions 关联，只在「历年试卷」整卷练习与试卷详情中可见，
 * 不计入首页/考点目录的专项练习题量，也不进入专题组卷题池。
 */
const TOPIC_QUESTION_SQL = 'NOT EXISTS (SELECT 1 FROM paper_questions pq WHERE pq.question_id = q.id)';

/** 首页总览 */
export function overviewStats(ctx: DbContext): OverviewStats {
  const qCount = queryOne<CountRow>(ctx.raw, 'SELECT COUNT(*) AS c FROM questions');
  const topicCount = queryOne<CountRow>(
    ctx.raw,
    `SELECT COUNT(*) AS c FROM questions q WHERE ${TOPIC_QUESTION_SQL}`
  );
  // 背题会话不参与「练习场次」统计；组卷后一题未答的空白场次也不计入。
  const sCount = queryOne<CountRow>(
    ctx.raw,
    'SELECT COUNT(*) AS c FROM practice_sessions WHERE study_mode = 0 AND answered_count > 0'
  );
  // 总作答包含主观题；正确率只以有客观判分的记录为分母，避免申论把分数拉低。
  const aAgg = queryOne<SumRow>(
    ctx.raw,
    `SELECT COUNT(*) AS c,
            COALESCE(SUM(CASE WHEN is_correct = 1 THEN 1 ELSE 0 END), 0) AS correct,
            COALESCE(SUM(CASE WHEN is_correct IS NOT NULL THEN 1 ELSE 0 END), 0) AS judged
     FROM answer_records WHERE ${ATTEMPTED_SQL}`
  );
  const recent = queryOne<CountRow>(
    ctx.raw,
    `SELECT COUNT(*) AS c FROM answer_records WHERE answered_at >= ? AND ${ATTEMPTED_SQL}`,
    [Date.now() - 7 * DAY_MS]
  );
  const fav = queryOne<CountRow>(
    ctx.raw,
    'SELECT COUNT(*) AS c FROM question_latest_flags WHERE marked_favorite = 1'
  );

  const todayStart = startOfLocalDay(Date.now());
  const todayRows = queryOne<CountRow>(
    ctx.raw,
    `SELECT COUNT(*) AS c FROM answer_records WHERE answered_at >= ? AND ${ATTEMPTED_SQL}`,
    [todayStart]
  );
  const todaySessions = queryOne<CountRow>(
    ctx.raw,
    'SELECT COUNT(*) AS c FROM practice_sessions WHERE study_mode = 0 AND finished_at IS NOT NULL AND finished_at >= ?',
    [todayStart]
  );
  // 错题数：与错题本列表 / 知识树 / 组卷池**同一口径**（复用 wrongBookScopeSql）。
  // 历史 bug：这里曾只写 `qlo.is_correct = 0`，导致「答对后选择保留」的题在错题本里
  // 看得见、首页计数却少一个；「选择移出」的题已不在错题本，首页却仍然计入。
  // P2-1：错题变式池（wrongQuestionPool）只抽行测题（申论走固定 5 题入口），首页计数必须同口径
  // 排除申论，否则会出现「首页显示 N 道、错题变式只能抽到子集」。
  const wrong = queryOne<CountRow>(
    ctx.raw,
    `SELECT COUNT(*) AS c FROM questions q WHERE ${wrongBookScopeSql('q')} AND q.module NOT LIKE 'shenlun_%'`
  );
  const notes = queryOne<CountRow>(ctx.raw, 'SELECT COUNT(*) AS c FROM notes');

  const dayRows = queryAll<{ d: string }>(
    ctx.raw,
    `SELECT DISTINCT date(answered_at / 1000, 'unixepoch', 'localtime') AS d
     FROM answer_records WHERE ${ATTEMPTED_SQL} ORDER BY d DESC LIMIT 400`
  );

  const answered = aAgg?.c ?? 0;
  const correct = aAgg?.correct ?? 0;
  return {
    totalQuestions: qCount?.c ?? 0,
    topicQuestionCount: topicCount?.c ?? 0,
    totalSessions: sCount?.c ?? 0,
    totalAnswers: answered,
    overallAccuracy:
      (aAgg?.judged ?? 0) > 0 ? correct / (aAgg?.judged ?? 1) : 0,
    recent7DaysAnswers: recent?.c ?? 0,
    favoriteCount: fav?.c ?? 0,
    streakDays: computeStreak(
      dayRows.map((r) => r.d),
      Date.now()
    ),
    todayAnswers: todayRows?.c ?? 0,
    todaySessions: todaySessions?.c ?? 0,
    // 预测分：累计已答正确率 × 100（保留一位小数），与结果页 / 仪表盘同口径
    scoreEstimate:
      (aAgg?.judged ?? 0) > 0 ? Math.round((correct / (aAgg?.judged ?? 1)) * 1000) / 10 : 0,
    wrongCount: wrong?.c ?? 0,
    noteCount: notes?.c ?? 0
  };
}

/* ============================== 真题卷列表（历年试卷） ============================== */

interface SourceAggRow {
  source: string;
  question_count: number;
  avg_difficulty: number | null;
  year: number | null;
  region: string | null;
  image_question_count: number;
}

interface SourceModuleRow {
  source: string;
  module: string;
  c: number;
}

interface SourceSessionRow {
  id: string;
  source: string | null;
  answered: number;
  correct: number;
  /** 有客观判分的作答数（主观题 is_correct 为 NULL，不计入得分） */
  judged: number;
  finished: number | null;
  started: number;
  totalQuestions: number;
  byType: string | null;
  byModule: string | null;
}

/**
 * 历年试卷列表（对标粉笔「历年试卷」）：按 source 聚合题库里的真题，
 * 附带题量、平均难度、模块构成、做过的次数与最高得分、最近一次练习的状态。
 * 「做过几次」按会话 paperConfig.source 匹配（真题卷组卷 / 整卷开练都会带上 source）。
 */
export function paperSources(ctx: DbContext): PaperSourceSummary[] {
  const sessionRows = queryAll<SourceSessionRow>(
    ctx.raw,
    `SELECT id, json_extract(paper_config, '$.config.source') AS source,
            answered_count AS answered, correct_count AS correct,
            total_questions AS totalQuestions,
            json_extract(paper_config, '$.config.byType') AS byType,
            json_extract(paper_config, '$.config.byModule') AS byModule,
            (SELECT COUNT(*) FROM answer_records ar
              WHERE ar.session_id = practice_sessions.id AND ar.is_correct IS NOT NULL) AS judged,
            finished_at AS finished, started_at AS started
     FROM practice_sessions
     WHERE study_mode = 0
       AND paper_config IS NOT NULL AND json_extract(paper_config, '$.config.source') IS NOT NULL`
  );
  const sessionsBySource = new Map<string, SourceSessionRow[]>();
  for (const row of sessionRows) {
    if (row.source === null) continue;
    const list = sessionsBySource.get(row.source) ?? [];
    list.push(row);
    sessionsBySource.set(row.source, list);
  }

  function sessionStats(source: string, paperQuestionCount: number): {
    attempts: number;
    finishedAttempts: number;
    bestScore: number | null;
    lastSessionId: string | null;
    lastFinished: boolean;
  } {
    // 空白会话不算一次练习；局部抽取（按题型/按模块）也不冒充整套试卷完成。
    const sessions = (sessionsBySource.get(source) ?? [])
      .filter((session) => session.answered > 0)
      .sort((a, b) => b.started - a.started);
    const latest = sessions[0];
    let best: number | null = null;
    let finishedAttempts = 0;
    for (const session of sessions) {
      if (session.finished === null) continue;
      const fullPaper =
        session.byType === null &&
        session.byModule === null &&
        (paperQuestionCount <= 0 || session.totalQuestions >= paperQuestionCount);
      if (!fullPaper) continue;
      finishedAttempts += 1;
      // 得分只按客观判分题计算；纯主观（申论）场次不产生 0 分拉低最高分。
      // 优先使用按卷面章节/题干声明分计算的成绩，避免不同题量/模块被统一成正确率。
      if (session.judged <= 0) continue;
      const detailed = scoreSession(ctx, session.id);
      const score = detailed?.percent ?? sessionScore(session.correct, session.judged);
      best = best === null ? score : Math.max(best, score);
    }
    return {
      attempts: sessions.length,
      finishedAttempts,
      bestScore: best,
      lastSessionId: latest !== undefined ? latest.id : null,
      lastFinished: latest !== undefined && latest.finished !== null
    };
  }

  const paperRows = queryAll<{
    id: string;
    source: string;
    year: number | null;
    region: string;
    exam_type: string;
    variant: string;
    difficulty: number;
    question_count: number;
    image_question_count: number;
    chapters: string | null;
    pdf_file: string | null;
  }>(
    ctx.raw,
    `SELECT id, source, year, region, exam_type, variant, difficulty, question_count,
            image_question_count, chapters, pdf_file
     FROM papers
     WHERE id NOT LIKE 'fenbi-compose-%'
     ORDER BY year DESC, source ASC`
  );

  const paperSummaries: PaperSourceSummary[] = [];
  const knownSources = new Set<string>();
  if (paperRows.length > 0) {
    const moduleRows = queryAll<{ paper_id: string; module: string; c: number }>(
      ctx.raw,
      `SELECT pq.paper_id AS paper_id, q.module AS module, COUNT(*) AS c
       FROM paper_questions pq JOIN questions q ON q.id = pq.question_id
       GROUP BY pq.paper_id, q.module`
    );
    const modulesByPaper = new Map<string, Partial<Record<ExamModule, number>>>();
    for (const row of moduleRows) {
      const map = modulesByPaper.get(row.paper_id) ?? {};
      map[row.module as ExamModule] = row.c;
      modulesByPaper.set(row.paper_id, map);
    }
    // 图片题数按当前关联题目实时统计，不依赖导入时写入的冗余字段（题目编辑后仍准确）。
    const imageRows = queryAll<{ paper_id: string; image_question_count: number }>(
      ctx.raw,
      `SELECT pq.paper_id AS paper_id,
              SUM(CASE WHEN q.has_images = 1 THEN 1 ELSE 0 END) AS image_question_count
       FROM paper_questions pq JOIN questions q ON q.id = pq.question_id
       GROUP BY pq.paper_id`
    );
    const imagesByPaper = new Map(
      imageRows.map((row) => [row.paper_id, row.image_question_count] as const)
    );
    for (const row of paperRows) {
      knownSources.add(row.source);
      let chapters: PaperChapter[] = [];
      if (row.chapters !== null) {
        try {
          const parsed: unknown = JSON.parse(row.chapters);
          if (Array.isArray(parsed)) chapters = parsed as PaperChapter[];
        } catch {
          chapters = [];
        }
      }
      paperSummaries.push({
        id: row.id,
        source: row.source,
        year: row.year,
        region: row.region,
        examType: row.exam_type,
        variant: row.variant,
        difficulty: row.difficulty,
        questionCount: row.question_count,
        imageQuestionCount: imagesByPaper.get(row.id) ?? row.image_question_count,
        chapters,
        pdfFile: row.pdf_file,
        avgDifficulty: row.difficulty,
        moduleCounts: modulesByPaper.get(row.id) ?? {},
        ...sessionStats(row.source, row.question_count)
      });
    }
  }

  // 题库里用户自己导入 / 内容包之外的 source：仍需出现在试卷列表里（尤其是手工导入的题）。
  const agg = queryAll<SourceAggRow>(
    ctx.raw,
    `SELECT source AS source,
            COUNT(*) AS question_count,
            AVG(difficulty) AS avg_difficulty,
            MAX(year) AS year,
            MAX(NULLIF(region, '')) AS region,
            SUM(CASE WHEN has_images = 1 THEN 1 ELSE 0 END) AS image_question_count
     FROM questions WHERE source != ''
     GROUP BY source ORDER BY source DESC`
  );
  const moduleRows = queryAll<SourceModuleRow>(
    ctx.raw,
    `SELECT source AS source, module AS module, COUNT(*) AS c FROM questions WHERE source != '' GROUP BY source, module`
  );
  const modulesBySource = new Map<string, Partial<Record<ExamModule, number>>>();
  for (const row of moduleRows) {
    const map = modulesBySource.get(row.source) ?? {};
    map[row.module as ExamModule] = row.c;
    modulesBySource.set(row.source, map);
  }
  for (const row of agg) {
    if (knownSources.has(row.source)) continue;
    const difficulty = row.avg_difficulty !== null ? Math.round(row.avg_difficulty * 10) / 10 : 0;
    paperSummaries.push({
      // P2-65：旧实现所有合成条目共用 id=''，按 id 查详情会落进幽灵空卷面。
      // 给按 source 聚合的条目一个稳定且不会与真实 papers.id 冲突的合成 id。
      id: `source:${row.source}`,
      source: row.source,
      year: row.year,
      region: row.region ?? '',
      examType: '',
      variant: '',
      difficulty,
      questionCount: row.question_count,
      imageQuestionCount: row.image_question_count,
      chapters: [],
      pdfFile: null,
      avgDifficulty: difficulty,
      moduleCounts: modulesBySource.get(row.source) ?? {},
      ...sessionStats(row.source, row.question_count)
    });
  }
  // 新包试卷与用户手工导入的 source 统一按年份倒序排列，避免自定义试卷被挤到最后一页。
  paperSummaries.sort(
    (a, b) => (b.year ?? 0) - (a.year ?? 0) || a.source.localeCompare(b.source, 'zh-CN')
  );
  return paperSummaries;
}

/* ============================== 错题 / 收藏 / 笔记（知识树数量） ============================== */

/**
 * 知识树筛选参数（粉笔「我的错题/收藏/笔记」页的筛选行）：
 * - sinceMs/untilMs：录入时间范围（按作答/收藏/笔记时间过滤；null=不限）
 * - wrongAutoRemove：仅 wrong 有效。true（默认）=订正答对自动移出（最近一次仍错才算错题）；
 *   false=曾经错过就保留在错题本（即使后来做对），用于考前覆盖式复习。
 */
export interface KnowledgeFilter {
  sinceMs?: number | undefined;
  untilMs?: number | undefined;
  wrongAutoRemove?: boolean | undefined;
}

/** 时间范围片段（` AND col >= since AND col <= until`；未传/<=0 视为不限，返回空串） */
function rangeSql(col: string, since: number | null, until: number | null): string {
  const parts: string[] = [];
  if (since !== null) parts.push(`${col} >= ${Math.floor(since)}`);
  if (until !== null) parts.push(`${col} <= ${Math.floor(until)}`);
  return parts.length > 0 ? ` AND ${parts.join(' AND ')}` : '';
}

/** 从筛选参数取出时间范围（<=0 与未传都视为不限） */
function filterRange(filter?: KnowledgeFilter): { since: number | null; until: number | null } {
  return {
    since: filter?.sinceMs !== undefined && filter.sinceMs > 0 ? filter.sinceMs : null,
    until: filter?.untilMs !== undefined && filter.untilMs > 0 ? filter.untilMs : null
  };
}

/**
 * 错题口径 SQL 片段——**全仓唯一实现**。
 *
 * 语义：`((最近一次作答仍错) OR 逐题保留) AND NOT 逐题移出`
 * - base：默认（wrongAutoRemove=true）看 question_latest_outcome 物化表的最近一次作答；
 *   wrongAutoRemove=false 时退化为「曾经错过」（answer_records 里存在 is_correct=0 记录）。
 * - kept：错题训练答对后用户选择「保留」→ 即使最近一次答对也仍在错题本。
 * - removed：选择「移出」→ 无论 base/kept 如何都不在错题本（优先于 kept）。
 *
 * `filter` 省略时**不含时间过滤**，供组卷等没有时间筛选行的调用点复用；
 * 传入 filter 时时间过滤按 answered_at / wbo.updated_at 生效。
 *
 * 调用点：knowledgeWhereSql('wrong')（知识树统计 / 题库列表 wrongOnly）、
 * sessionService.wrongQuestionPool（错题变式组卷）。历史教训：这三处曾各写一份，
 * 结果「保留」的题进得了列表却进不了组卷池、「移出」的题反被组卷池抽到。
 */
export function wrongBookScopeSql(alias: string, filter?: KnowledgeFilter): string {
  const { since, until } = filterRange(filter);
  const timeCond = (col: string): string => rangeSql(col, since, until);
  const autoRemove = filter?.wrongAutoRemove !== false; // 默认 true
  const base = !autoRemove
    ? // 关闭自动移除：曾经错过即算错题（任何一条 is_correct=0 记录，按时间过滤）
      `EXISTS (
        SELECT 1 FROM answer_records ar
        WHERE ar.question_id = ${alias}.id AND ar.is_correct = 0${timeCond('ar.answered_at')}
      )`
    : // 开启自动移除（默认）：每题最近一次作答仍错；时间过滤作用于最近一次记录。
      // 走 question_latest_outcome 物化表（PK 查找 + (is_correct, answered_at) 索引），
      // 不再对 answer_records 做 ROW_NUMBER 全表扫描。
      `${alias}.id IN (
        SELECT qlo.question_id FROM question_latest_outcome qlo
        WHERE qlo.is_correct = 0${timeCond('qlo.answered_at')}
      )`;
  // 逐题覆盖：错题训练答对后用户选择「保留」→ kept；选择「移出」→ removed。
  const kept = `EXISTS (
    SELECT 1 FROM wrong_book_overrides wbo
    WHERE wbo.question_id = ${alias}.id AND wbo.state = 'kept'${timeCond('wbo.updated_at')}
  )`;
  const removed = `EXISTS (
    SELECT 1 FROM wrong_book_overrides wbo
    WHERE wbo.question_id = ${alias}.id AND wbo.state = 'removed'
  )`;
  return `((${base}) OR ${kept}) AND NOT ${removed}`;
}

/**
 * 题目集合口径（三种知识树共用，统计与开练必须同口径）：
 * - wrong：每题最近一次作答仍为错（订正答对即自动移出错题），逐题 kept/removed 覆盖生效；
 * - favorite：任一作答记录带收藏标记；
 * - note：存在关联到该题的笔记。
 */
export function knowledgeWhereSql(kind: KnowledgeKind, alias: string, filter?: KnowledgeFilter): string {
  const { since, until } = filterRange(filter);
  // 时间过滤片段（按记录时间 answered_at / 笔记 updated_at）
  const timeCond = (col: string): string => rangeSql(col, since, until);

  if (kind === 'wrong') {
    // 与错题变式组卷池共用同一片段：任何一处单独改口径都会让「保留/移出」互相矛盾。
    return wrongBookScopeSql(alias, filter);
  }
  if (kind === 'favorite') {
    return `${alias}.id IN (
      SELECT qf.question_id FROM question_latest_flags qf
      WHERE qf.marked_favorite = 1${timeCond('qf.favorite_at')}
    )`;
  }
  return `EXISTS (SELECT 1 FROM notes n WHERE n.target_type = 'question' AND n.target_id = ${alias}.id${timeCond('n.updated_at')})`;
}

/** 错题 / 收藏 / 笔记按「模块 + 知识点」计数（只返回有题的考点；模块顺序与题库一致） */
export function knowledgeCounts(ctx: DbContext, kind: KnowledgeKind, filter?: KnowledgeFilter): KnowledgeCountRow[] {
  const rows = queryAll<CatalogTotalRow>(
    ctx.raw,
    `SELECT q.module AS module, q.sub_module AS sub_module, COUNT(*) AS total
     FROM questions q
     WHERE ${knowledgeWhereSql(kind, 'q', filter)}
     GROUP BY q.module, q.sub_module`
  );
  const moduleIndex = new Map<string, number>(EXAM_MODULES.map((m, i) => [m, i]));
  return rows
    .map((r) => ({ module: r.module as ExamModule, subModule: r.sub_module, count: r.total }))
    .sort((x, y) => {
      const mx = moduleIndex.get(x.module) ?? 99;
      const my = moduleIndex.get(y.module) ?? 99;
      if (mx !== my) return mx - my;
      return y.count - x.count;
    });
}

/* ============================== 连续学习天数 ============================== */

/** 本地时区自然日的 0 点时间戳 */
export function startOfLocalDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** 本地时区日期键 YYYY-MM-DD */
export function localDateKey(ts: number): string {
  const d = new Date(ts);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

/**
 * 连续学习天数：从今天往前逐日检查（今天尚未学习时从昨天起算，不打断连击）。
 * 输入为 SQL 取出的本地日期键（倒序、已去重）。
 */
export function computeStreak(dayKeys: readonly string[], now: number): number {
  const set = new Set(dayKeys);
  const cursor = new Date(startOfLocalDay(now));
  if (!set.has(localDateKey(cursor.getTime()))) {
    cursor.setDate(cursor.getDate() - 1);
  }
  let streak = 0;
  while (set.has(localDateKey(cursor.getTime()))) {
    streak += 1;
    cursor.setDate(cursor.getDate() - 1);
  }
  return streak;
}

/* ============================== 考点目录 ============================== */

interface CatalogTotalRow {
  module: string;
  sub_module: string;
  total: number;
}

interface CatalogAnsweredRow {
  module: string;
  sub_module: string;
  answered: number;
  judged: number;
  correct: number | null;
  last: number | null;
}

/** 考点掌握状态分档：未做 / 无客观判分（申论） / 薄弱（<60%）/ 待关注（60–75%）/ 良好（≥75%） */
export function subModuleStatus(
  answered: number,
  accuracy: number,
  judged?: number
): SubModuleStatus {
  if (answered === 0) return 'unpracticed';
  // 只有主观作答（申论草稿）没有对错，不能算薄弱，标为「待关注」
  if (judged !== undefined && judged === 0) return 'watch';
  if (accuracy < WEAK_ACCURACY_THRESHOLD) return 'weak';
  if (accuracy < WATCH_ACCURACY_THRESHOLD) return 'watch';
  return 'good';
}

/**
 * 考点目录（对标粉笔「考点闯关」）：以「模块 + 知识点」为最小考点，
 * 汇总题库题量与个人进度（每题取最近一次作答，重复刷题不会把进度刷超 100%）。
 *
 * 口径：answered = 有任何作答的题数（含申论主观作答，复用 ATTEMPTED_SQL）；
 * accuracy 只在有客观判分的题（judged）上计算，避免申论题把正确率拉到 0。
 */
export function subModuleCatalog(ctx: DbContext): SubModuleCatalogRow[] {
  const totalRows = queryAll<CatalogTotalRow>(
    ctx.raw,
    `SELECT q.module AS module, q.sub_module AS sub_module, COUNT(*) AS total
     FROM questions q
     WHERE ${TOPIC_QUESTION_SQL}
     GROUP BY q.module, q.sub_module`
  );
  // 每题进度走 question_latest_outcome 物化表（已按 ATTEMPTED_SQL 口径预筛「已作答」），
  // 重复刷题不会把进度刷超 100%；正确率只在有客观判分的题（judged）上计算。
  // 专题进度只统计专题题：历年试卷里的作答不混入专项练习。
  const answeredRows = queryAll<CatalogAnsweredRow>(
    ctx.raw,
    `SELECT q.module AS module, q.sub_module AS sub_module,
            COUNT(*) AS answered,
            SUM(CASE WHEN qlo.is_correct IS NOT NULL THEN 1 ELSE 0 END) AS judged,
            SUM(CASE WHEN qlo.is_correct = 1 THEN 1 ELSE 0 END) AS correct,
            MAX(qlo.answered_at) AS last
     FROM question_latest_outcome qlo
     JOIN questions q ON q.id = qlo.question_id
     WHERE ${TOPIC_QUESTION_SQL}
     GROUP BY q.module, q.sub_module`
  );

  const answeredMap = new Map<string, CatalogAnsweredRow>();
  for (const r of answeredRows) answeredMap.set(`${r.module}::${r.sub_module}`, r);

  const rows: SubModuleCatalogRow[] = totalRows.map((r) => {
    const a = answeredMap.get(`${r.module}::${r.sub_module}`);
    const answered = a?.answered ?? 0;
    const judged = a?.judged ?? 0;
    const correct = a?.correct ?? 0;
    const accuracy = judged > 0 ? correct / judged : 0;
    return {
      module: r.module as ExamModule,
      subModule: r.sub_module,
      total: r.total,
      answered,
      judged,
      correct,
      accuracy,
      lastAnsweredAt: a?.last ?? null,
      status: subModuleStatus(answered, accuracy, judged)
    };
  });

  const moduleIndex = new Map<string, number>(EXAM_MODULES.map((m, i) => [m, i]));
  rows.sort((x, y) => {
    const mx = moduleIndex.get(x.module) ?? 99;
    const my = moduleIndex.get(y.module) ?? 99;
    if (mx !== my) return mx - my;
    return x.subModule.localeCompare(y.subModule, 'zh-CN');
  });
  return rows;
}

/* ============================== 历史得分分布 ============================== */

interface SessionScoreRow {
  id: string;
  answered: number;
  correct: number;
  judged: number;
}

/** 按正确率折算的单场得分（0–100，与结果页/仪表盘同口径） */
export function sessionScore(correct: number, answered: number): number {
  if (answered <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((correct / answered) * 100)));
}

/**
 * 个人历史得分分布（对标粉笔报告页「得分分布图」；单机版只有自己的数据）：
 * 固定 10 个 10 分档（0–9 … 90–100），并给出本次成绩在分布中的位置。
 */
export function scoreDistribution(ctx: DbContext, sessionId?: string): ScoreDistribution {
  const rows = queryAll<SessionScoreRow>(
    ctx.raw,
    `SELECT ps.id, ps.answered_count AS answered, ps.correct_count AS correct,
            (SELECT COUNT(*) FROM answer_records ar
              WHERE ar.session_id = ps.id AND ar.is_correct IS NOT NULL) AS judged
     FROM practice_sessions ps
     WHERE ps.finished_at IS NOT NULL AND ps.answered_count > 0
       AND EXISTS (SELECT 1 FROM answer_records ar
                   WHERE ar.session_id = ps.id AND ar.is_correct IS NOT NULL)`
  );
  const buckets: ScoreBucket[] = [];
  for (let from = 0; from <= 90; from += 10) buckets.push({ from, count: 0 });

  let sum = 0;
  let best: number | null = null;
  let current: number | null = null;
  for (const r of rows) {
    const detailed = scoreSession(ctx, r.id);
    const score = detailed?.percent ?? sessionScore(r.correct, r.judged);
    const idx = Math.min(9, Math.floor(score / 10));
    const bucket = buckets[idx];
    if (bucket !== undefined) bucket.count += 1;
    sum += score;
    best = best === null ? score : Math.max(best, score);
    if (sessionId !== undefined && r.id === sessionId) current = score;
  }

  return {
    buckets,
    total: rows.length,
    average: rows.length > 0 ? Math.round((sum / rows.length) * 10) / 10 : null,
    best,
    current
  };
}


/** 组卷用：各模块平均用时 */
export function avgTimeByModule(ctx: DbContext): Record<string, number> {
  const rows = queryAll<AvgTimeRow>(
    ctx.raw,
    `SELECT q.module AS module, AVG(ar.time_spent_seconds) AS avg_time
     FROM answer_records ar JOIN questions q ON q.id = ar.question_id
     WHERE ${ATTEMPTED_SQL}
     GROUP BY q.module`
  );
  const out: Record<string, number> = {};
  for (const r of rows) {
    if (r.avg_time !== null && r.avg_time > 0) out[r.module] = r.avg_time;
  }
  return out;
}

/** 组卷用：过去 N 天内作答过的题目 id（避重窗口） */
export function recentlyUsedQuestionIds(ctx: DbContext, days: number): string[] {
  const cutoff = Date.now() - Math.max(0, days) * DAY_MS;
  const rows = queryAll<QuestionIdRow>(
    ctx.raw,
    `SELECT DISTINCT question_id AS question_id FROM answer_records
     WHERE answered_at >= ? AND ${ATTEMPTED_SQL}`,
    [cutoff]
  );
  return rows.map((r) => r.question_id);
}

/**
 * 出题范围题目 id 集合（考点目录 / 自定义刷题共用口径）：
 * - undone：还没有任何已判分作答记录的题（= 未做）
 * - wrong：每题最近一次作答为错的题（旧错已订正的不再计入）
 */
export function scopeQuestionIds(ctx: DbContext, scope: 'undone' | 'wrong'): Set<string> {
  if (scope === 'undone') {
    // 未做 = 不在物化表里（物化表只含「已作答」记录，口径 = ATTEMPTED_SQL）
    const rows = queryAll<QuestionIdRow>(
      ctx.raw,
      `SELECT q.id AS question_id FROM questions q
       WHERE NOT EXISTS (SELECT 1 FROM question_latest_outcome qlo WHERE qlo.question_id = q.id)`
    );
    return new Set(rows.map((r) => r.question_id));
  }
  // 错题范围开练：必须与错题本列表**同一口径**（复用 wrongBookScopeSql）。
  // 历史 bug：这里曾只写 `qlo.is_correct = 0`，导致「按错题范围开练」会抽到用户
  // 已经选择「移出错题本」的题，反而抽不到「答对后选择保留」的题——直接违背用户意图。
  const rows = queryAll<QuestionIdRow>(
    ctx.raw,
    `SELECT q.id AS question_id FROM questions q WHERE ${wrongBookScopeSql('q')}`
  );
  return new Set(rows.map((r) => r.question_id));
}


/** 弱项强化组卷输入：模块正确率摘要（仅含有数据的模块） */
export function weaknessInputs(
  summaries: readonly ModuleSummary[]
): Array<{ module: ExamModule; accuracy: number; avgTimeSeconds: number }> {
  return summaries
    .filter((s) => s.answered > 0)
    .map((s) => ({ module: s.module, accuracy: s.accuracy, avgTimeSeconds: s.avgTime }));
}

/** 集合开练的题目行（排序只需最小字段集） */
export interface ScopedQuestionRow {
  id: string;
  module: ExamModule;
  createdAt: number;
}

/**
 * 集合开练的题目排序（对标粉笔错题本「题目排序方式」）。
 *
 * 口径说明：
 * - 默认 module：行测模块顺序 + 创建时间，便于按模块集中复习（收藏 / 笔记也只有这一种与随机）；
 * - recent_wrong：最近答错优先（数据源 = 物化表 question_latest_outcome，只含已作答记录）；
 * - wrong_count：历史错误次数优先（answer_records 中 is_correct = 0 的条数）；
 * - random：种子洗牌（可复现；不传 seed 时用调用方给的当前时间）。
 *
 * 非错题集合选 recent_wrong / wrong_count 时安全退化为 module（不抛错）。
 */
export function orderScopedQuestions(
  ctx: DbContext,
  kind: KnowledgeKind,
  rows: readonly ScopedQuestionRow[],
  order: ScopeOrder,
  seed: number = Date.now()
): ScopedQuestionRow[] {
  if (order === 'random') {
    return seededShuffle(rows, mulberry32(seed));
  }

  const moduleRank = new Map<string, number>(EXAM_MODULES.map((m, i) => [m, i]));
  const byModule = (a: ScopedQuestionRow, b: ScopedQuestionRow): number =>
    (moduleRank.get(a.module) ?? 99) - (moduleRank.get(b.module) ?? 99) ||
    a.createdAt - b.createdAt;

  if (kind !== 'wrong') return [...rows].sort(byModule);

  if (order === 'recent_wrong') {
    // 用「最近一次答错」的时间排序，而不是物化表的当前状态：
    // 关闭「订正正确自动移除」时，已订正的题仍在错题集合里，但 qlo.is_correct=1 查不到时间，
    // 会被错误地排到所有未订正题之后。MAX(answered_at) WHERE is_correct = 0 对两种口径都正确。
    const latestWrong = queryAll<{ question_id: string; answered_at: number }>(
      ctx.raw,
      `SELECT question_id, MAX(answered_at) AS answered_at
       FROM answer_records WHERE is_correct = 0 GROUP BY question_id`
    );
    const answeredAt = new Map(latestWrong.map((r) => [r.question_id, r.answered_at]));
    return [...rows].sort(
      (a, b) => (answeredAt.get(b.id) ?? 0) - (answeredAt.get(a.id) ?? 0) || byModule(a, b)
    );
  }

  if (order === 'wrong_count') {
    const counts = queryAll<{ question_id: string; c: number }>(
      ctx.raw,
      `SELECT question_id, COUNT(*) AS c FROM answer_records
       WHERE is_correct = 0 GROUP BY question_id`
    );
    const countByQuestion = new Map(counts.map((r) => [r.question_id, r.c]));
    return [...rows].sort(
      (a, b) => (countByQuestion.get(b.id) ?? 0) - (countByQuestion.get(a.id) ?? 0) || byModule(a, b)
    );
  }

  return [...rows].sort(byModule);
}
