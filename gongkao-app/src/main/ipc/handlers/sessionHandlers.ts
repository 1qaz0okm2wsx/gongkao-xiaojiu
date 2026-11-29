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
  startSession,
  startSessionFromIds,
  toComposerQuestions,
  wrongQuestionPool
} from '@main/services/sessionService';
import { composePaper } from '@main/services/paperComposer';
import { ensurePaperIntegrity } from '@main/services/sourceLibraryService';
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

/** 组卷公共前置：构建题目池与避重集合 */
function buildComposeInput(config: IpcContract['paper:compose']['req']) {
  const ctx = getDb();
  let poolRows = ctx.orm.select().from(questions).all();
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
  const excludeDays = config.excludeRecentDays ?? DEFAULT_EXCLUDE_RECENT_DAYS;
  const recent =
    config.excludeRecentDays === 0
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

export const sessionHandlers: Partial<{
  [K in keyof IpcContract]: Handler<K>;
}> = {
  'session:start': (payload) => {
    return startSession(getDb(), payload);
  },

  'session:saveAnswer': (payload) => {
    return saveAnswer(getDb(), payload);
  },

  'session:finish': (payload) => {
    return finishSession(getDb(), payload.sessionId);
  },

  'session:get': (payload) => {
    const data = getSession(getDb(), payload.id);
    if (data === null) throw new Error(`会话不存在: ${payload.id}`);
    return data;
  },

  'session:summary': (payload) => {
    return getSessionSummary(getDb(), payload.id);
  },

  'session:list': (payload) => {
    return listSessions(getDb(), payload.page, payload.pageSize, {
      kind: payload.kind,
      sinceMs: payload.sinceMs,
      untilMs: payload.untilMs
    });
  },

  'session:delete': (payload) => {
    return deleteSessions(getDb(), payload.ids);
  },

  'paper:compose': (payload) => {
    return composePaper(buildComposeInput(payload));
  },

  'paper:composeAndStart': (payload) => {
    const { durationSeconds, studyMode, ...config } = payload;
    const result = composePaper(buildComposeInput(config));
    if (result.questionIds.length === 0) {
      throw new Error(
        `组卷失败，题目数为 0。${result.meta.warnings.length > 0 ? `原因：${result.meta.warnings.join('；')}` : ''}`
      );
    }
    const mode: SessionMode =
      config.mode === 'topic' || config.mode === 'sub_module' ? 'special_drill' : 'paper';
    const started = startSessionFromIds(
      getDb(),
      mode,
      composeTitle(config, result.questionIds.length),
      result.questionIds,
      config,
      durationSeconds,
      studyMode === true
    );
    return { sessionId: started.sessionId };
  },

  'paper:wrongPool': (payload) => {
    return { questionIds: wrongQuestionPool(getDb(), payload.limit) };
  },

  'paper:sources': () => {
    const rows = getDb().orm
      .select({ source: questions.source })
      .from(questions)
      .all();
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
      payload.studyMode === true
    );
    return { sessionId: started.sessionId };
  },

  // 整卷开练（对标粉笔「历年试卷 → 点试卷 → 整卷做题」）：该 source 的全部题目按行测模块顺序排列，
  // 不抽样、不洗牌；同一 source 可反复开练（历史练习在试卷列表里显示次数与最高分）。
  'paper:startSource': async (payload) => {
    const ctx = getDb();
    let source = payload.source ?? '';
    let ids: string[];

    if (payload.paperId !== undefined) {
      // 先校验卷面完整性：题被删/导入中断时从源 JSON 补回，避免整卷练习少题。
      const integrity = await ensurePaperIntegrity(ctx, payload.paperId);
      const missing = Math.max(0, integrity.expected - integrity.linked);
      if (missing > 0 && integrity.repaired === 0) {
        throw new Error(
          `试卷不完整：卷面 ${integrity.expected} 题，当前只有 ${integrity.linked} 题。${integrity.message ?? ''}`
        );
      }
      const paper = ctx.orm.select().from(papers).where(eq(papers.id, payload.paperId)).all()[0];
      if (paper === undefined) throw new Error(`试卷不存在：${payload.paperId}`);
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
      undefined,
      payload.studyMode === true
    );
    return { sessionId: started.sessionId };
  }
};
