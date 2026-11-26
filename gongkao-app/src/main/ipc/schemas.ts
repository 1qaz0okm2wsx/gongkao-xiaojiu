/**
 * ipc/schemas.ts — 所有 IPC 请求的 Zod 运行时校验（提示词 2：不信任渲染进程传来的任何数据）。
 *
 * 每个 schema 都显式标注 `z.ZodType<对应契约 Req>`，编译期强制与 contract.ts 对齐；
 * 运行时校验失败时 handler 注册器返回统一错误。
 */
import { z } from 'zod';
import {
  AI_PROVIDERS,
  COGNITIVE_LEVELS,
  DRILL_STATUSES,
  ERROR_REASON_TAGS,
  EXAM_MODULES,
  IMPORT_STRATEGIES,
  KNOWLEDGE_KINDS,
  NOTE_TARGET_TYPES,
  QUESTION_TYPES,
  SESSION_MODES
} from '@shared/types';
import type {
  ComposeConfig,
  PageReq,
  SaveAiConfigReq,
  SaveAnswerReq
} from '@shared/types';
import type {
  GenerateDrillReq,
  ImportExecuteReq,
  ListQuestionsReq,
  NotesListReq,
  OpenFileReq,
  SaveEssayDraftReq,
  SaveNoteReq,
  SaveQuestionReq,
  SessionStartReq
} from './contract';
import type { IpcChannel, IpcContract } from './contract';
import type { KvGetReq, KvSetReq } from './contract';

const emptyObject = z.object({}).strict() as z.ZodType<Record<string, never>>;

const pageReq: z.ZodType<PageReq> = z.object({
  page: z.number().int().min(1),
  pageSize: z.number().int().min(1).max(200)
});

const days = z.object({ days: z.number().int().min(1).max(3650).optional() });

/** 错因分布统计视角：all=错题+蒙对合并（默认）/ wrong=仅真实错题 / lucky=仅蒙对标记 */
const errorDistReqSchema = z.object({
  days: z.number().int().min(1).max(3650).optional(),
  scope: z.enum(['all', 'wrong', 'lucky']).optional()
});

/* ============================== 题库 ============================== */

export const listQuestionsReqSchema: z.ZodType<ListQuestionsReq> = z.object({
  page: z.number().int().min(1),
  pageSize: z.number().int().min(1).max(200),
  filters: z.object({
    modules: z.array(z.enum(EXAM_MODULES)).optional(),
    types: z.array(z.enum(QUESTION_TYPES)).optional(),
    difficultyMin: z.number().int().min(1).max(5).optional(),
    difficultyMax: z.number().int().min(1).max(5).optional(),
    year: z.number().int().min(1900).max(2100).optional(),
    source: z.string().max(200).optional(),
    subModule: z.string().max(200).optional(),
    tagIds: z.array(z.string().max(64)).max(50).optional(),
    hasNote: z.boolean().optional(),
    favoriteOnly: z.boolean().optional(),
    wrongOnly: z.boolean().optional(),
    keyword: z.string().max(200).optional()
  }),
  sort: z
    .enum(['created_desc', 'created_asc', 'difficulty_asc', 'difficulty_desc'])
    .optional()
});

export const questionDetailReqSchema = z.object({ id: z.string().min(1).max(64) });

export const saveQuestionReqSchema: z.ZodType<SaveQuestionReq> = z.object({
  id: z.string().min(1).max(64).optional(),
  type: z.enum(QUESTION_TYPES),
  stem: z.string().min(1).max(20000),
  options: z.record(z.string().max(200)).nullable(),
  correctAnswer: z.union([z.string().max(2000), z.array(z.string().max(50))]),
  explanation: z.string().max(50000),
  module: z.enum(EXAM_MODULES),
  subModule: z.string().max(200),
  difficulty: z.number().int().min(1).max(5),
  source: z.string().max(200),
  year: z.number().int().min(1900).max(2100).nullable(),
  cognitiveLevel: z.enum(COGNITIVE_LEVELS).nullable(),
  material: z.string().max(50000).nullable(),
  groupId: z.string().max(64).nullable(),
  tags: z.array(z.string().min(1).max(50)).max(20)
});

export const deleteQuestionsReqSchema = z.object({
  ids: z.array(z.string().min(1).max(64)).min(1).max(500)
});

export const mergeDuplicatesReqSchema = z.object({
  keepId: z.string().min(1).max(64),
  removeIds: z.array(z.string().min(1).max(64)).min(1).max(500)
});

export const questionHistoryReqSchema = z.object({ id: z.string().min(1).max(64) });

export const tagCreateReqSchema = z.object({
  name: z.string().min(1).max(50),
  category: z.string().min(1).max(50)
});

/* ============================== 导入 ============================== */

export const importParseFileReqSchema = z.object({ path: z.string().min(1).max(1000) });

export const importRemapCsvReqSchema = z.object({
  stagingToken: z.string().min(8).max(64),
  mapping: z.record(z.string().max(40))
});

export const importExecuteReqSchema: z.ZodType<ImportExecuteReq> = z.object({
  stagingToken: z.string().min(8).max(64),
  strategy: z.enum(IMPORT_STRATEGIES),
  mapping: z.record(z.string().max(40)).optional()
});

/* ============================== 组卷 ============================== */

const difficultyRatio = z.object({
  easy: z.number().min(0).max(100),
  medium: z.number().min(0).max(100),
  hard: z.number().min(0).max(100)
});

const weaknessInput = z.object({
  module: z.enum(EXAM_MODULES),
  accuracy: z.number().min(0).max(1),
  avgTimeSeconds: z.number().min(0).max(24 * 3600),
  answered: z.number().int().min(0).max(10_000_000).optional()
});

/** 与 contract 的 ComposeConfig 判别联合严格对应 */
const composeYearFrom = z.number().int().min(1900).max(2100).optional();
export const composeConfigSchema: z.ZodType<ComposeConfig> = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('module_balance'),
    moduleCounts: z.record(z.number().int().min(1).max(500)).refine(
      (obj) => Object.keys(obj).length > 0,
      { message: 'moduleCounts 不能为空' }
    ),
    yearFrom: composeYearFrom,
    excludeRecentDays: z.number().int().min(0).max(3650).optional(),
    seed: z.number().int().optional()
  }),
  z.object({
    mode: z.literal('difficulty_gradient'),
    totalQuestions: z.number().int().min(1).max(500),
    ratio: difficultyRatio,
    modules: z.array(z.enum(EXAM_MODULES)).optional(),
    yearFrom: composeYearFrom,
    excludeRecentDays: z.number().int().min(0).max(3650).optional(),
    seed: z.number().int().optional()
  }),
  z.object({
    mode: z.literal('weakness'),
    totalQuestions: z.number().int().min(1).max(500),
    weaknesses: z.array(weaknessInput).max(20),
    yearFrom: composeYearFrom,
    excludeRecentDays: z.number().int().min(0).max(3650).optional(),
    seed: z.number().int().optional()
  }),
  z.object({
    mode: z.literal('wrong_variation'),
    totalQuestions: z.number().int().min(1).max(500),
    wrongQuestionIds: z.array(z.string().min(1).max(64)).min(1).max(2000),
    includeOriginal: z.boolean().optional(),
    yearFrom: composeYearFrom,
    excludeRecentDays: z.number().int().min(0).max(3650).optional(),
    seed: z.number().int().optional()
  }),
  z.object({
    mode: z.literal('real_paper'),
    source: z.string().min(1).max(200),
    byType: z.record(z.number().int().min(1).max(500)).optional(),
    byModule: z
      .array(z.object({ module: z.enum(EXAM_MODULES), count: z.number().int().min(1).max(500) }))
      .max(EXAM_MODULES.length)
      .optional(),
    yearFrom: composeYearFrom,
    excludeRecentDays: z.number().int().min(0).max(3650).optional(),
    seed: z.number().int().optional()
  }),
  z.object({
    mode: z.literal('sub_module'),
    module: z.enum(EXAM_MODULES),
    subModule: z.string().max(200),
    totalQuestions: z.number().int().min(1).max(500),
    scope: z.enum(['all', 'undone', 'wrong']).optional(),
    yearFrom: composeYearFrom,
    excludeRecentDays: z.number().int().min(0).max(3650).optional(),
    seed: z.number().int().optional()
  })
]);

/* ============================== 会话 ============================== */

export const sessionStartReqSchema: z.ZodType<SessionStartReq> = z.object({
  mode: z.enum(SESSION_MODES),
  title: z.string().min(1).max(200),
  questionIds: z.array(z.string().min(1).max(64)).min(1).max(500),
  durationSeconds: z.number().int().min(120).max(24 * 3600).optional(),
  paperConfig: composeConfigSchema.optional()
});

export const saveAnswerReqSchema: z.ZodType<SaveAnswerReq> = z.object({
  sessionId: z.string().min(1).max(64),
  questionId: z.string().min(1).max(64),
  userAnswer: z.union([z.string().max(5000), z.array(z.string().max(50)), z.null()]),
  timeSpentSeconds: z.number().min(0).max(24 * 3600),
  markedUncertain: z.boolean(),
  markedFavorite: z.boolean(),
  // 错因收敛为预定义枚举（UI 仅提供这些标签；防止任意字符串污染错因统计）
  errorReasonTag: z.enum(ERROR_REASON_TAGS).optional()
});

export const sessionFinishReqSchema = z.object({ sessionId: z.string().min(1).max(64) });
export const sessionGetReqSchema = z.object({ id: z.string().min(1).max(64) });

export const wrongPoolReqSchema = z.object({ limit: z.number().int().min(1).max(1000) });

/** 整卷开练：source = 真题卷名（年份 + 地区 + 试卷名） */
export const paperSourceReqSchema = z.object({ source: z.string().min(1).max(200) });

/** 组卷并开始：在 ComposeConfig 之上叠加可选倒计时 */
export const composeAndStartReqSchema: z.ZodType<
  ComposeConfig & { durationSeconds?: number | undefined }
> = z.intersection(
  composeConfigSchema,
  z.object({
    durationSeconds: z.number().int().min(120).max(24 * 3600).optional()
  })
);

/* ============================== AI ============================== */

export const aiSetConfigReqSchema: z.ZodType<SaveAiConfigReq> = z.object({
  provider: z.enum(AI_PROVIDERS),
  baseUrl: z.string().url().max(300),
  model: z.string().min(1).max(100),
  apiKey: z.string().max(500)
});

export const aiExplainReqSchema = z.object({
  questionId: z.string().min(1).max(64),
  userAnswer: z.union([z.string().max(5000), z.array(z.string().max(50)), z.null()]),
  isCorrect: z.boolean().nullable()
});

/* ============================== 专题练习 ============================== */

export const generateDrillReqSchema: z.ZodType<GenerateDrillReq> = z.object({
  targetModule: z.enum(EXAM_MODULES),
  subModules: z.array(z.string().max(200)).max(50).optional(),
  count: z.number().int().min(1).max(100),
  useAi: z.boolean(),
  answerScope: z.enum(['all', 'undone', 'wrong']).optional()
});

export const drillGetReqSchema = z.object({ id: z.string().min(1).max(64) });

export const drillUpdateStatusReqSchema = z.object({
  id: z.string().min(1).max(64),
  status: z.enum(DRILL_STATUSES)
});

/* ============================== 笔记 ============================== */

export const notesListReqSchema: z.ZodType<NotesListReq> = z.object({
  page: z.number().int().min(1),
  pageSize: z.number().int().min(1).max(200),
  filters: z.object({
    targetType: z.enum(NOTE_TARGET_TYPES).optional(),
    questionId: z.string().max(64).optional(),
    keyword: z.string().max(200).optional()
  })
});

export const saveNoteReqSchema: z.ZodType<SaveNoteReq> = z.object({
  id: z.string().min(1).max(64).optional(),
  targetType: z.enum(NOTE_TARGET_TYPES),
  targetId: z.string().max(64).optional(),
  title: z.string().max(200),
  contentMarkdown: z.string().max(200000),
  contentJson: z.string().max(500000).optional()
});

/* ============================== 申论 ============================== */

export const saveEssayDraftReqSchema: z.ZodType<SaveEssayDraftReq> = z.object({
  questionId: z.string().min(1).max(64),
  draftContent: z.string().max(100000),
  selfAssessmentScore: z.number().int().min(0).max(100).optional()
});

export const saveHighlightsReqSchema = z.object({
  questionId: z.string().min(1).max(64),
  highlights: z
    .array(
      z
        .object({
          paragraphIndex: z.number().int().min(0).max(1000),
          start: z.number().int().min(0),
          end: z.number().int().min(0)
        })
        .refine((v) => v.end > v.start, { message: '高亮区间无效' })
    )
    .max(500)
});

export const getHighlightsReqSchema = z.object({ questionId: z.string().min(1).max(64) });

/* ============================== 设置 / 通用 ============================== */

export const kvGetReqSchema: z.ZodType<KvGetReq> = z.object({
  key: z.string().min(1).max(200)
});

export const kvSetReqSchema: z.ZodType<KvSetReq> = z.object({
  key: z.string().min(1).max(200),
  value: z.string().max(2_000_000)
});

export const openFileReqSchema: z.ZodType<OpenFileReq> = z.object({
  title: z.string().max(100),
  extensions: z.array(z.string().min(1).max(10)).max(10),
  includeContent: z.boolean().optional()
});

/* ============================== 注册表 ============================== */

export type ReqSchema = z.ZodType<IpcContract[IpcChannel]['req']>;export const reqSchemas: { [K in IpcChannel]: ReqSchema } = {
  'question:list': listQuestionsReqSchema,
  'question:detail': questionDetailReqSchema,
  'question:save': saveQuestionReqSchema,
  'question:delete': deleteQuestionsReqSchema,
  'question:dedupeScan': emptyObject,
  'question:mergeDuplicates': mergeDuplicatesReqSchema,
  'question:history': questionHistoryReqSchema,
  'tag:list': emptyObject,
  'tag:create': tagCreateReqSchema,
  'import:parseFile': importParseFileReqSchema,
  'import:remapCsv': importRemapCsvReqSchema,
  'import:execute': importExecuteReqSchema,
  'session:start': sessionStartReqSchema,
  'session:saveAnswer': saveAnswerReqSchema,
  'session:finish': sessionFinishReqSchema,
  'session:get': sessionGetReqSchema,
  'session:summary': sessionGetReqSchema,
  'session:list': pageReq,
  'paper:compose': composeConfigSchema,
  'paper:composeAndStart': composeAndStartReqSchema,
  'paper:wrongPool': wrongPoolReqSchema,
  'paper:sources': emptyObject,
  'paper:listSources': emptyObject,
  'paper:startSource': paperSourceReqSchema,
  'analytics:moduleSummary': days,
  'analytics:errorDistribution': errorDistReqSchema,
  'analytics:subModuleHeatmap': days,
  'analytics:subModuleCatalog': emptyObject,
  'analytics:knowledgeCounts': z.object({ kind: z.enum(KNOWLEDGE_KINDS) }),
  'session:startByScope': z.object({
    kind: z.enum(KNOWLEDGE_KINDS),
    module: z.enum(EXAM_MODULES).optional(),
    subModule: z.string().max(200).optional()
  }),
  'analytics:scoreDistribution': z.object({ sessionId: z.string().min(1).max(64).optional() }),
  'analytics:radar': days,
  'analytics:overview': emptyObject,
  'ai:getConfig': emptyObject,
  'ai:setConfig': aiSetConfigReqSchema,
  'ai:diagnose': days,
  'ai:explainQuestion': aiExplainReqSchema,
  'ai:analysisHistory': pageReq,
  'drill:generate': generateDrillReqSchema,
  'drill:list': emptyObject,
  'drill:get': drillGetReqSchema,
  'drill:updateStatus': drillUpdateStatusReqSchema,
  'drill:delete': drillGetReqSchema,
  'drill:start': drillGetReqSchema,
  'notes:list': notesListReqSchema,
  'notes:get': drillGetReqSchema,
  'notes:save': saveNoteReqSchema,
  'notes:delete': deleteQuestionsReqSchema,
  'notes:export': drillGetReqSchema,
  'notes:exportAll': emptyObject,
  'essay:saveDraft': saveEssayDraftReqSchema,
  'essay:listDrafts': drillGetReqSchema,
  'essay:getDraft': drillGetReqSchema,
  'essay:evaluate': drillGetReqSchema,
  'essay:getHighlights': getHighlightsReqSchema,
  'essay:saveHighlights': saveHighlightsReqSchema,
  'settings:get': kvGetReqSchema,
  'settings:set': kvSetReqSchema,
  'db:backup': emptyObject,
  'app:openDataDir': emptyObject,
  'dialog:openFile': openFileReqSchema,
  'app:info': emptyObject
};

/** 统一校验错误 */
export class IpcValidationError extends Error {
  constructor(channel: string, issues: string) {
    super(`IPC 参数校验失败 [${channel}]: ${issues}`);
    this.name = 'IpcValidationError';
  }
}
