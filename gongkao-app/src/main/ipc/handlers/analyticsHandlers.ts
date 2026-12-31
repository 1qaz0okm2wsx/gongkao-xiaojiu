/**
 * ipc/handlers/analyticsHandlers.ts — 学习分析与专题练习 handler（提示词 6/7）。
 */
import type { IpcMainInvokeEvent } from 'electron';
import { inArray } from 'drizzle-orm';
import type { IpcContract } from '../contract';
import {
  buildRadar,
  errorDistribution,
  knowledgeCounts,
  moduleSummary,
  overviewStats,
  scoreDistribution,
  subModuleCatalog,
  subModuleHeatmap,
  tagHeatmap
} from '@main/services/analytics';
import {
  deleteDrill,
  generateDrill,
  generateDrillWithAi,
  getDrill,
  listDrills,
  updateDrillStatus
} from '@main/services/drillService';
import { startSession } from '@main/services/sessionService';
import { getStudyGoal, moduleGoalGaps, saveStudyGoal, scoreTrend } from '@main/services/goalService';
import { scoreSession } from '@main/services/scoring';
import { applyAlignments, scanBankAlignments, taxonomyByModule } from '@main/services/taxonomyService';
import { getDb } from '@main/db/client';
import { scheduleUserDataExport } from '@main/services/userDataService';
import { setWrongBookOverride } from '@main/services/wrongBookService';
import { questions } from '@main/db/schema';

type Handler<K extends keyof IpcContract> = (
  payload: IpcContract[K]['req'],
  event: IpcMainInvokeEvent
) => Promise<IpcContract[K]['res']> | IpcContract[K]['res'];

export const analyticsHandlers: Partial<{
  [K in keyof IpcContract]: Handler<K>;
}> = {
  'analytics:moduleSummary': (payload) => {
    return { summaries: moduleSummary(getDb(), payload.days) };
  },

  'analytics:errorDistribution': (payload) => {
    return { items: errorDistribution(getDb(), payload.days, payload.scope ?? 'all') };
  },

  'analytics:subModuleHeatmap': (payload) => {
    const ctx = getDb();
    return { rows: subModuleHeatmap(ctx, payload.days), tagRows: tagHeatmap(ctx, payload.days) };
  },

  'analytics:subModuleCatalog': () => {
    return { rows: subModuleCatalog(getDb()) };
  },

  'wrongbook:setOverride': (payload) => {
    const ctx = getDb();
    setWrongBookOverride(ctx, payload.questionId, payload.state);
    scheduleUserDataExport(ctx, 1500, { collections: ['wrong-book-overrides'] });
    return { ok: true };
  },

  'analytics:knowledgeCounts': (payload) => {
    return {
      rows: knowledgeCounts(getDb(), payload.kind, {
        sinceMs: payload.sinceMs,
        untilMs: payload.untilMs,
        wrongAutoRemove: payload.wrongAutoRemove
      })
    };
  },

  'analytics:scoreDistribution': (payload) => {
    return scoreDistribution(getDb(), payload.sessionId);
  },

  'analytics:sessionScore': (payload) => {
    const score = scoreSession(getDb(), payload.sessionId);
    if (score === null) throw new Error('会话不存在或没有题目');
    return score;
  },

  'analytics:radar': (payload) => {
    const summaries = moduleSummary(getDb(), payload.days);
    return { dimensions: buildRadar(summaries) };
  },

  'analytics:overview': () => {
    return { stats: overviewStats(getDb()) };
  },

  'analytics:moduleGaps': (payload) => {
    return { rows: moduleGoalGaps(getDb(), payload.days) };
  },

  'analytics:scoreTrend': (payload) => {
    return { points: scoreTrend(getDb(), payload.limit ?? 100, payload.days) };
  },

  'goals:get': () => {
    return { goal: getStudyGoal(getDb()) };
  },

  'goals:set': (payload) => {
    const ctx = getDb();
    const goal = saveStudyGoal(ctx, payload);
    scheduleUserDataExport(ctx, 1500, { collections: ['goals'] });
    return { goal };
  },

  'taxonomy:alignSuggestions': () => {
    return { suggestions: scanBankAlignments(getDb()) };
  },

  'taxonomy:applyAlignment': (payload) => {
    return { updated: applyAlignments(getDb(), payload.renames) };
  },

  'taxonomy:byModule': (payload) => {
    return { entries: taxonomyByModule(payload.module) };
  },

  'drill:generate': async (payload) => {
    if (payload.useAi) {
      const result = await generateDrillWithAi(getDb(), {
        targetModule: payload.targetModule,
        subModules: payload.subModules,
        count: payload.count,
        useAi: true,
        answerScope: payload.answerScope
      });
      if (result.degraded) {
        console.warn(`[drill] AI 降级：${result.message ?? 'unknown'}`);
      }
      // 降级原因并入 warnings，UI 可透出
      scheduleUserDataExport(getDb(), 1500, { collections: ['drills'] });
      const warnings =
        result.message !== null ? [...result.warnings, result.message] : result.warnings;
      return { drill: result.drill, warnings };
    }
    const rule = generateDrill(getDb(), {
      targetModule: payload.targetModule,
      subModules: payload.subModules,
      count: payload.count,
      useAi: false,
      answerScope: payload.answerScope
    });
    scheduleUserDataExport(getDb(), 1500, { collections: ['drills'] });
    return { drill: rule.drill, warnings: rule.warnings };
  },

  'drill:list': () => {
    return { drills: listDrills(getDb()) };
  },

  'drill:get': (payload) => {
    const ctx = getDb();
    const found = getDrill(ctx, payload.id);
    if (found === null) throw new Error(`专题练习不存在: ${payload.id}`);

    // 按 drill.questionIds 顺序返回题目摘要
    const rows =
      found.questionIds.length > 0
        ? ctx.orm.select().from(questions).where(inArray(questions.id, found.questionIds)).all()
        : [];
    const byId = new Map(rows.map((r) => [r.id, r]));
    const questionSummaries = found.questionIds
      .map((qid) => byId.get(qid))
      .filter((r): r is NonNullable<typeof r> => r !== undefined)
      .map((r) => ({
        id: r.id,
        type: r.type,
        stem: r.stem,
        module: r.module,
        subModule: r.subModule,
        difficulty: r.difficulty,
        source: r.source,
        year: r.year ?? null,
        hasImages: r.hasImages,
        imageCount: r.imageCount,
        hasNote: false,
        favorite: false,
        wrong: false,
        createdAt: r.createdAt
      }));
    return { drill: found.drill, questions: questionSummaries };
  },

  'drill:updateStatus': (payload) => {
    const ctx = getDb();
    updateDrillStatus(ctx, payload.id, payload.status);
    scheduleUserDataExport(ctx, 1500, { collections: ['drills'] });
    return { ok: true };
  },

  'drill:delete': (payload) => {
    const ctx = getDb();
    deleteDrill(ctx, payload.id);
    scheduleUserDataExport(ctx, 1500, { collections: ['drills'] });
    return { ok: true };
  },

  'drill:start': (payload) => {
    const ctx = getDb();
    const found = getDrill(ctx, payload.id);
    if (found === null) throw new Error(`专题练习不存在: ${payload.id}`);
    if (found.questionIds.length === 0) throw new Error('该专题练习没有题目');
    const started = startSession(ctx, {
      mode: 'special_drill',
      title: found.drill.title,
      questionIds: found.questionIds,
      paperConfig: undefined,
      durationSeconds: undefined
    });
    updateDrillStatus(ctx, payload.id, 'in_progress');
    // 开练会把 drills.status 写为 in_progress，与 drill:updateStatus 同属用户数据变更，
    // 必须一并调度导出，否则 1.5s 防抖窗口内退出且 flush 失败时专题状态会回退。
    scheduleUserDataExport(ctx, 1500, { collections: ['drills'] });
    return { sessionId: started.sessionId };
  }
};
