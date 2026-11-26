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
  subModuleHeatmap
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
import { getDb } from '@main/db/client';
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
    return { rows: subModuleHeatmap(getDb(), payload.days) };
  },

  'analytics:subModuleCatalog': () => {
    return { rows: subModuleCatalog(getDb()) };
  },

  'analytics:knowledgeCounts': (payload) => {
    return { rows: knowledgeCounts(getDb(), payload.kind) };
  },

  'analytics:scoreDistribution': (payload) => {
    return scoreDistribution(getDb(), payload.sessionId);
  },

  'analytics:radar': (payload) => {
    const summaries = moduleSummary(getDb(), payload.days);
    return { dimensions: buildRadar(summaries) };
  },

  'analytics:overview': () => {
    return { stats: overviewStats(getDb()) };
  },

  'drill:generate': async (payload) => {
    if (payload.useAi) {
      const result = await generateDrillWithAi(getDb(), {
        targetModule: payload.targetModule,
        subModules: payload.subModules,
        count: payload.count,
        useAi: true
      });
      if (result.degraded) {
        console.warn(`[drill] AI 降级：${result.message ?? 'unknown'}`);
      }
      // 降级原因并入 warnings，UI 可透出
      const warnings =
        result.message !== null ? [...result.warnings, result.message] : result.warnings;
      return { drill: result.drill, warnings };
    }
    const rule = generateDrill(getDb(), {
      targetModule: payload.targetModule,
      subModules: payload.subModules,
      count: payload.count,
      useAi: false
    });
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
        hasNote: false,
        favorite: false,
        wrong: false,
        createdAt: r.createdAt
      }));
    return { drill: found.drill, questions: questionSummaries };
  },

  'drill:updateStatus': (payload) => {
    updateDrillStatus(getDb(), payload.id, payload.status);
    return { ok: true };
  },

  'drill:delete': (payload) => {
    deleteDrill(getDb(), payload.id);
    return { ok: true };
  },

  'drill:start': (payload) => {
    const found = getDrill(getDb(), payload.id);
    if (found === null) throw new Error(`专题练习不存在: ${payload.id}`);
    if (found.questionIds.length === 0) throw new Error('该专题练习没有题目');
    const started = startSession(getDb(), {
      mode: 'special_drill',
      title: found.drill.title,
      questionIds: found.questionIds,
      paperConfig: undefined,
      durationSeconds: undefined
    });
    updateDrillStatus(getDb(), payload.id, 'in_progress');
    return { sessionId: started.sessionId };
  }
};
