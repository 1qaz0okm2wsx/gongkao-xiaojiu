/**
 * ipc/handlers/sessionHandlers.ts — 练习会话与组卷 handler（提示词 4/5）。
 */
import type { IpcMainInvokeEvent } from 'electron';
import { and, eq } from 'drizzle-orm';
import { sql } from 'drizzle-orm';
import type { IpcContract } from '../contract';
import type { SessionMode } from '@shared/types';
import { EXAM_MODULE_LABELS, KNOWLEDGE_KIND_LABELS, PAPER_MODULE_ORDER } from '@shared/types';
import { DEFAULT_EXCLUDE_RECENT_DAYS } from '@shared/constants';
import {
  deleteSessions,
  finishSession,
  getSession,
  getSessionSummary,
  listSessions,
  saveAnswer,
  setAnswerErrorReason,
  setSessionPaused,
  startSession,
  startSessionFromIds,
  toComposerQuestions,
  wrongQuestionPool
} from '@main/services/sessionService';
import { composePaper } from '@main/services/paperComposer';
import {
  composeShenlunSourceQuestions,
  composeSourceQuestions,
  ensurePaperIntegrity
} from '@main/services/sourceLibraryService';
import {
  scheduleUserDataExport
} from '@main/services/userDataService';
import {
  scheduleHistorySync,
  schedulePersonalSync,
  syncPersonalForSession
} from '@main/services/personalDataService';
import {
  avgTimeByModule,
  knowledgeWhereSql,
  orderScopedQuestions,
  paperSources,
  recentlyUsedQuestionIds,
  scopeQuestionIds
} from '@main/services/analytics';
import { getDb } from '@main/db/client';
import { paperQuestions, papers, questions } from '@main/db/schema';

type Handler<K extends keyof IpcContract> = (
  payload: IpcContract[K]['req'],
  event: IpcMainInvokeEvent
) => Promise<IpcContract[K]['res']> | IpcContract[K]['res'];

/** 智能组卷是否直接从未导入的源 JSON 抽题（专题为空时默认走源 JSON）。 */
function shouldUseSourceCompose(config: IpcContract['paper:compose']['req']): boolean {
  if (config.mode !== 'module_balance') return false;
  const moduleCounts = (config as { moduleCounts?: Record<string, number> }).moduleCounts;
  if (
    moduleCounts !== undefined &&
    Object.keys(moduleCounts).some((key) => key.startsWith('shenlun_'))
  ) {
    // 申论组卷仍走数据库里已导入的申论卷，源题库智能抽题目前只覆盖行测。
    return false;
  }
  const scope = (config as { poolScope?: 'auto' | 'topic' | 'paper' }).poolScope ?? 'auto';
  if (scope === 'topic') return false;
  if (scope === 'paper') return true;
  const row = getDb().raw
    .prepare(
      `SELECT COUNT(*) AS c FROM questions q
       WHERE NOT EXISTS (SELECT 1 FROM paper_questions pq WHERE pq.question_id = q.id)`
    )
    .get() as { c: number };
  return Number(row.c) === 0;
}

/** 组卷公共前置：构建题目池与避重集合 */
function buildComposeInput(config: IpcContract['paper:compose']['req']) {
  const ctx = getDb();
  // 只投影组卷字段：整行 select 会把 base64 图片（题干/选项/材料内嵌）全部读进主进程，
  // 765 套 / 8.8 万题时可达数百 MB，组卷一次就卡死甚至 OOM。
  let poolRows = ctx.orm
    .select({
      id: questions.id,
      type: questions.type,
      module: questions.module,
      subModule: questions.subModule,
      difficulty: questions.difficulty,
      source: questions.source,
      year: questions.year,
      hasImages: questions.hasImages,
      region: questions.region
    })
    .from(questions)
    .all();
  // 专题题库与历年试卷分离，但快速练习 / 智能组卷可以在专题为空时从历年试卷抽题：
  // - sub_module / topic（专项练习）永远只用专题题；
  // - real_paper 走试卷来源，不在此过滤；
  // - 其余组卷模式按 poolScope：auto=专题有题用专题，否则用历年试卷；topic/paper=用户显式选择。
  const paperQuestionIds = new Set(
    ctx.orm
      .select({ id: paperQuestions.questionId })
      .from(paperQuestions)
      .all()
      .map((row) => row.id)
  );
  const requestedScope = (config as { poolScope?: 'auto' | 'topic' | 'paper' }).poolScope ?? 'auto';
  if (config.mode !== 'real_paper') {
    let scope: 'topic' | 'paper';
    if (config.mode === 'sub_module' || config.mode === 'topic') {
      scope = 'topic';
    } else if (requestedScope === 'auto') {
      const topicCount = poolRows.reduce(
        (count, row) => (paperQuestionIds.has(row.id) ? count : count + 1),
        0
      );
      scope = topicCount > 0 ? 'topic' : 'paper';
    } else {
      scope = requestedScope;
    }
    poolRows =
      scope === 'topic'
        ? poolRows.filter((row) => !paperQuestionIds.has(row.id))
        : poolRows.filter((row) => paperQuestionIds.has(row.id));
  }
  // 考点/专题的「仅未做 / 仅错题」：在进组卷引擎前把题池收敛到目标集合，
  // 与专题练习 / 自定义刷题的 answerScope 口径完全一致（每题最近一次作答）。
  const scope =
    (config.mode === 'sub_module' || config.mode === 'topic') ? config.scope : undefined;
  if (scope !== undefined && scope !== 'all') {
    const allowed = scopeQuestionIds(ctx, scope);
    poolRows = poolRows.filter((r) => allowed.has(r.id));
  }
  // 题池级筛选：年份上限、难度区间、地区、图片题。
  // 年份下限由组卷引擎统一处理（保持既有 warning 口径），这里不重复。
  const filter = config as {
    yearTo?: number | undefined;
    difficultyMin?: number | undefined;
    difficultyMax?: number | undefined;
    regions?: string[] | undefined;
    imageOnly?: boolean | undefined;
  };
  if (filter.yearTo !== undefined) {
    poolRows = poolRows.filter((r) => r.year !== null && r.year <= filter.yearTo!);
  }
  if (filter.difficultyMin !== undefined) {
    poolRows = poolRows.filter((r) => r.difficulty >= filter.difficultyMin!);
  }
  if (filter.difficultyMax !== undefined) {
    poolRows = poolRows.filter((r) => r.difficulty <= filter.difficultyMax!);
  }
  if (filter.regions !== undefined && filter.regions.length > 0) {
    const regions = new Set(filter.regions);
    poolRows = poolRows.filter((r) => regions.has(r.region));
  }
  if (filter.imageOnly === true) {
    poolRows = poolRows.filter((r) => r.hasImages);
  }
  const avoidDone = (config as { avoidDone?: boolean }).avoidDone === true;
  const excludeDays = config.excludeRecentDays ?? DEFAULT_EXCLUDE_RECENT_DAYS;
  const recent =
    avoidDone
      ? recentlyUsedQuestionIds(ctx, 36_500)
      : config.excludeRecentDays === 0
        ? []
        : recentlyUsedQuestionIds(ctx, excludeDays);
  return {
    config,
    pool: toComposerQuestions(poolRows),
    recentlyUsedIds: recent,
    avgTimeByModule: avgTimeByModule(ctx)
  };
}

function composeTitle(config: IpcContract['paper:compose']['req'], count: number): string {
  switch (config.mode) {
    case 'module_balance':
      return `模块均衡练习（${count} 题）`;
    case 'difficulty_gradient':
      return `难度梯度练习（${count} 题）`;
    case 'weakness':
      return '弱项强化练习';
    case 'wrong_variation':
      return '错题变式练习';
    case 'real_paper':
      return `真题卷 · ${config.source}`;
    case 'sub_module':
      return `考点专项 · ${config.subModule === '' ? '未分类' : config.subModule}（${count} 题）`;
    case 'topic': {
      const modules = [...new Set(config.targets.map((t) => EXAM_MODULE_LABELS[t.module]))];
      return `专题练习 · ${modules.join(' / ')}（${count} 题）`;
    }
    default:
      return '练习';
  }
}

/**
 * 严格题量校验：组卷预览（paper:compose）与真正开练（paper:composeAndStart）必须同口径。
 * 旧实现只在开练时校验，预览会显示「共 130 题」，点开始却报题量不足。
 */
export function assertStrictComposeCount(
  config: IpcContract['paper:compose']['req'],
  result: { questionIds: string[]; meta: { warnings: string[] } }
): void {
  const strictCount = (config as { strictCount?: boolean }).strictCount === true;
  if (!strictCount || config.mode !== 'module_balance') return;
  const requested = Object.values(config.moduleCounts).reduce(
    (sum, count) => sum + Math.max(0, Math.floor(Number(count) || 0)),
    0
  );
  if (result.questionIds.length < requested) {
    throw new Error(
      `题量不足：需要 ${requested} 题，当前只能抽取 ${result.questionIds.length} 题。` +
        (result.meta.warnings.length > 0 ? `原因：${result.meta.warnings.join('；')}` : '')
    );
  }
}

export const sessionHandlers: Partial<{
  [K in keyof IpcContract]: Handler<K>;
}> = {
  'session:start': (payload) => {
    return startSession(getDb(), payload);
  },

  'session:saveAnswer': (payload) => {
    const ctx = getDb();
    const result = saveAnswer(ctx, payload);
    // 答题路径先写 SQLite；后台 1.5 秒防抖把本次会话增量落到 user-data JSON，
    // 避免关闭应用时一次性导出大量数据。收藏/存疑仍额外刷新集合视图。
    const flagsChanged = payload.favoriteChanged === true || payload.uncertainChanged === true;
    scheduleUserDataExport(ctx, 1500, {
      sessions: [payload.sessionId],
      ...(flagsChanged ? { collections: ['flags' as const] } : {})
    });
    if (flagsChanged) {
      schedulePersonalSync(ctx);
    }
    return result;
  },

  'session:setErrorReason': (payload) => {
    const ctx = getDb();
    setAnswerErrorReason(
      ctx,
      payload.sessionId,
      payload.questionId,
      payload.errorReasonTag
    );
    scheduleUserDataExport(ctx, 1500, { sessions: [payload.sessionId] });
    return { ok: true };
  },

  'session:finish': (payload) => {
    const ctx = getDb();
    const result = finishSession(ctx, payload.sessionId, payload.pausedTotalMs ?? 0);
    // 交卷响应不被全量历史/集合 JSON 重建阻塞：派生视图在后台合并刷新。
    schedulePersonalSync(ctx, payload.sessionId);
    scheduleHistorySync(ctx);
    // 交卷后 user-data 也应尽快包含本场作答（README/关闭保护都以此为前提）。
    scheduleUserDataExport(ctx, 1500, { sessions: [payload.sessionId], collections: ['stats-snapshots'] });
    return result;
  },

  'session:get': (payload) => {
    const data = getSession(getDb(), payload.id);
    if (data === null) throw new Error(`会话不存在: ${payload.id}`);
    return data;
  },

  'session:setPaused': (payload) => {
    const result = setSessionPaused(getDb(), payload.id, payload.paused);
    scheduleUserDataExport(getDb(), 1500, { sessions: [payload.id] });
    return result;
  },

  'session:summary': (payload) => {
    return getSessionSummary(getDb(), payload.id);
  },

  'session:list': (payload) => {
    return listSessions(getDb(), payload.page, payload.pageSize, {
      kind: payload.kind,
      sinceMs: payload.sinceMs,
      untilMs: payload.untilMs,
      hideEmpty: payload.hideEmpty
    });
  },

  'session:delete': (payload) => {
    const ctx = getDb();
    const result = deleteSessions(ctx, payload.ids);
    schedulePersonalSync(ctx);
    scheduleHistorySync(ctx);
    scheduleUserDataExport(ctx, 1500, { deletedSessions: payload.ids, collections: ['stats-snapshots'] });
    return result;
  },

  'paper:compose': async (payload) => {
    if (shouldUseSourceCompose(payload)) {
      const result = await composeSourceQuestions(getDb(), payload, false);
      // 预览与开练同口径：题量不足时立即报错，不能先显示 130 再在开始时失败。
      assertStrictComposeCount(payload, result);
      return result;
    }
    return composePaper(buildComposeInput(payload));
  },

  'paper:composeAndStart': async (payload) => {
    const { durationSeconds, gradingMode, ...config } = payload;
    const sourceMode = shouldUseSourceCompose(config);
    const isShenlunCompose =
      config.mode === 'module_balance' &&
      Object.keys(config.moduleCounts).some((key) => key.startsWith('shenlun_')) &&
      (config.poolScope ?? 'auto') !== 'topic';
    let result;
    try {
      if (isShenlunCompose) {
        // 申论智能组卷：点到「开始做题」时按需从本地源 JSON 导入少量卷，而不是提前整库导入。
        const requiredTotal = Object.values(config.moduleCounts).reduce(
          (sum, count) => sum + Math.max(0, Math.floor(Number(count) || 0)),
          0
        );
        const requiredModules = Object.keys(config.moduleCounts).filter(
          (key) => key.startsWith('shenlun_') && Number(config.moduleCounts[key] ?? 0) > 0
        );
        const shenlunKeys = Object.keys(config.moduleCounts).filter((key) =>
          key.startsWith('shenlun_')
        );
        if (
          requiredTotal !== 5 ||
          requiredModules.length !== 5 ||
          shenlunKeys.length !== 5 ||
          shenlunKeys.some((key) => Number(config.moduleCounts[key] ?? 0) !== 1)
        ) {
          throw new Error('申论智能组卷固定 5 题：5 个模块各 1 题，不能修改题量');
        }
        const ensured = await composeShenlunSourceQuestions(getDb(), config);
        result = ensured;
      } else {
        result = sourceMode
          ? await composeSourceQuestions(getDb(), config, true)
          : composePaper(buildComposeInput(config));
      }
    } catch (error) {
      console.error('[compose-source] failed:', error instanceof Error ? error.stack : error);
      throw error;
    }
    if (result.questionIds.length === 0) {
      throw new Error(
        `组卷失败，题目数为 0。${result.meta.warnings.length > 0 ? `原因：${result.meta.warnings.join('；')}。` : ''}` +
          '源题库与专题题库都没有可用题目。'
      );
    }
    const strictCount = (config as { strictCount?: boolean }).strictCount === true;
    if (strictCount && config.mode === 'module_balance') {
      assertStrictComposeCount(config as IpcContract['paper:compose']['req'], result);
    }
    // 会话类型必须与组卷入口语义一致：
    // - 真题卷 → paper（历史「试卷」筛选、试卷完成次数/最高分）
    // - 考点/专题 → special_drill（历史「专题」筛选）
    // - 模块均衡/难度/弱项/错题变式 → sequential（历史「练习」筛选；不能全部算作试卷，
    //   否则「练习」筛选永远为空，首页快速练习也会被标成「试卷」）
    const mode: SessionMode =
      sourceMode
        ? 'sequential'
        : config.mode === 'real_paper'
          ? 'paper'
          : config.mode === 'topic' || config.mode === 'sub_module'
            ? 'special_drill'
            : 'sequential';
    let started;
    try {
      started = startSessionFromIds(
        getDb(),
        mode,
        composeTitle(config, result.questionIds.length),
        result.questionIds,
        config,
        durationSeconds,
        false,
        gradingMode ?? (config.mode === 'real_paper' ? 'deferred' : 'immediate')
      );
    } catch (error) {
      console.error('[compose-start] failed:', error instanceof Error ? error.stack : error);
      throw error;
    }
    return { sessionId: started.sessionId, warnings: result.meta.warnings };
  },

  'paper:wrongPool': (payload) => {
    return { questionIds: wrongQuestionPool(getDb(), payload.limit) };
  },

  'paper:sources': () => {
    // 真题卷来源只取 papers 表：专题题库里手工题的 source 不能出现在真题卷选择器里。
    const rows = getDb().orm
      .select({ source: papers.source })
      .from(papers)
      .all()
      .filter((row) => !row.source.startsWith('智能组卷'));
    const sources = [...new Set(rows.map((r) => r.source).filter((s) => s.length > 0))];
    sources.sort();
    return { sources };
  },

  'paper:listSources': () => {
    return { papers: paperSources(getDb()) };
  },

  // 错题 / 收藏 / 笔记按集合开练（对标粉笔「我的错题 → 知识点 → 开始练习」）：
  // 统计（analytics:knowledgeCounts）与开练共用同一口径 SQL，保证「看到几道就练几道」。
  'session:startByScope': (payload) => {
    const ctx = getDb();
    // 与 analytics:knowledgeCounts 同口径：时间筛选与订正开关一并透传，保证「看到几道就练几道」
    const knowledgeFilter = {
      sinceMs: payload.sinceMs,
      untilMs: payload.untilMs,
      wrongAutoRemove: payload.wrongAutoRemove
    };
    const filters = [sql.raw(knowledgeWhereSql(payload.kind, 'questions', knowledgeFilter))];
    if (payload.module !== undefined) filters.push(eq(questions.module, payload.module));
    if (payload.subModule !== undefined) filters.push(eq(questions.subModule, payload.subModule));
    const rows = ctx.orm
      .select({ id: questions.id, module: questions.module, createdAt: questions.createdAt })
      .from(questions)
      .where(and(...filters))
      .all();
    if (rows.length === 0) {
      throw new Error('这个考点下没有符合条件的题目（错题订正答对后会自动移出错题）');
    }
    const ordered = orderScopedQuestions(
      ctx,
      payload.kind,
      rows,
      payload.order ?? 'module'
    );
    const scope =
      payload.module !== undefined
        ? `${EXAM_MODULE_LABELS[payload.module]}${payload.subModule !== undefined ? ` · ${payload.subModule}` : ''}`
        : '全部模块';
    const started = startSessionFromIds(
      ctx,
      'special_drill',
      `${KNOWLEDGE_KIND_LABELS[payload.kind]}练习 · ${scope}`,
      ordered.map((r) => r.id),
      undefined,
      undefined,
      false,
      'immediate',
      payload.kind
    );
    return { sessionId: started.sessionId };
  },

  // 整卷开练（对标粉笔「历年试卷 → 点试卷 → 整卷做题」）：该 source 的全部题目按行测模块顺序排列，
  // 不抽样、不洗牌；同一 source 可反复开练（历史练习在试卷列表里显示次数与最高分）。
  'paper:startSource': async (payload) => {
    const ctx = getDb();
    let source = payload.source ?? '';
    let ids: string[];

    let resolvedPaperId = payload.paperId;
    if (resolvedPaperId === undefined && payload.source !== undefined) {
      // 旧客户端/手工 source 开练也要先校验卷面；按卷名找到已入库的 paperId。
      resolvedPaperId = ctx.orm
        .select({ id: papers.id })
        .from(papers)
        .where(eq(papers.source, payload.source))
        .all()[0]?.id;
    } else if (resolvedPaperId !== undefined && payload.source !== undefined) {
      // 内容包 manifest 的 paper.id 可能与库内 id 不同（同 source 已由旧包/源题库
      // 以另一个 id 入库时，导入会复用已有行）。找不到 manifest id 就按 source 解析，
      // 不能让「历年试卷列表里有、点开却报试卷不存在」。
      const idHit = ctx.orm
        .select({ id: papers.id })
        .from(papers)
        .where(eq(papers.id, resolvedPaperId))
        .all()[0];
      if (idHit === undefined) {
        resolvedPaperId = ctx.orm
          .select({ id: papers.id })
          .from(papers)
          .where(eq(papers.source, payload.source))
          .all()[0]?.id;
      }
    }
    if (resolvedPaperId !== undefined) {
      // 先校验卷面完整性：题被删/导入中断时从源 JSON 补回，避免整卷练习少题。
      const integrity = await ensurePaperIntegrity(ctx, resolvedPaperId);
      const missing = Math.max(0, integrity.expected - integrity.linked);
      // 只要修复后仍然缺题就拒绝开卷：repaired>0 但 linked<expected 时带缺题开卷，
      // 会让整卷题号与作答统计对不上。
      if (missing > 0) {
        throw new Error(
          `试卷不完整：卷面 ${integrity.expected} 题，当前只有 ${integrity.linked} 题。${integrity.message ?? ''}`
        );
      }
      const paper = ctx.orm.select().from(papers).where(eq(papers.id, resolvedPaperId)).all()[0];
      if (paper === undefined) throw new Error(`试卷不存在：${resolvedPaperId}`);
      source = paper.source;
      const linked = ctx.orm
        .select({
          id: questions.id,
          sectionIndex: paperQuestions.sectionIndex,
          questionNumber: paperQuestions.questionNumber
        })
        .from(paperQuestions)
        .innerJoin(questions, eq(paperQuestions.questionId, questions.id))
        .where(eq(paperQuestions.paperId, paper.id))
        .orderBy(paperQuestions.sectionIndex, paperQuestions.questionNumber)
        .all();
      ids = linked.map((row) => row.id);
    } else {
      const rows = ctx.orm
        .select({ id: questions.id, module: questions.module, createdAt: questions.createdAt })
        .from(questions)
        .where(eq(questions.source, source))
        .all();
      if (rows.length === 0) throw new Error(`未找到来源为「${source}」的题目`);
      const order = new Map<string, number>(PAPER_MODULE_ORDER.map((m, i) => [m, i]));
      rows.sort(
        (a, b) =>
          (order.get(a.module) ?? 99) - (order.get(b.module) ?? 99) ||
          a.createdAt - b.createdAt
      );
      ids = rows.map((row) => row.id);
    }

    if (ids.length === 0) throw new Error(`试卷「${source}」没有关联题目`);
    const started = startSessionFromIds(
      ctx,
      'paper',
      `真题卷 · ${source}`,
      ids,
      { mode: 'real_paper', source, excludeRecentDays: 0 },
      payload.durationSeconds,
      false,
      'deferred'
    );
    // 打开整卷即建立个人数据文件（含当前作答次数与上次答案）。
    try {
      syncPersonalForSession(ctx, started.sessionId);
    } catch (error) {
      console.warn('[personal] sync on paper start failed:', error);
    }
    return { sessionId: started.sessionId };
  }
};
