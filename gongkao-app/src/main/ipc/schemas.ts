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
  SCOPE_ORDERS,
  SESSION_MODES
} from '@shared/types';
import type {
  ComposeConfig,
  PageReq,
  SaveAiConfigReq,
  SaveAnswerReq,
  SaveContentRepoConfigReq
} from '@shared/types';
import type {
  ExportQuestionsReq,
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

/** 关闭保存失败后的用户选择；只允许两个明确动作，默认（点 X）不在这里。 */
const closeRecoveryReqSchema = z
  .object({ action: z.enum(['retry', 'forceQuit']) })
  .strict() as z.ZodType<{ action: 'retry' | 'forceQuit' }>;

/** S-6：恢复冲突解除请求（choice=json 用桌面 JSON 覆盖当前库；choice=db 用当前库覆盖桌面 JSON） */
const resolveUserDataConflictReqSchema = z
  .object({
    choice: z.enum(['json', 'db']),
    confirmOverwriteUserData: z.boolean().optional()
  })
  .strict() as z.ZodType<{ choice: 'json' | 'db'; confirmOverwriteUserData?: boolean | undefined }>;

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

/** 题库筛选条件（question:list 与 question:export 共用同一口径） */
const questionFiltersSchema = z.object({
  scope: z.enum(['topic', 'paper', 'all']).optional(),
  modules: z.array(z.enum(EXAM_MODULES)).optional(),
  types: z.array(z.enum(QUESTION_TYPES)).optional(),
  difficultyMin: z.number().int().min(1).max(5).optional(),
  difficultyMax: z.number().int().min(1).max(5).optional(),
  year: z.number().int().min(1900).max(2100).optional(),
  source: z.string().max(200).optional(),
  subModule: z.string().max(200).optional(),
  hasImages: z.boolean().optional(),
  tagIds: z.array(z.string().max(64)).max(50).optional(),
  hasNote: z.boolean().optional(),
  favoriteOnly: z.boolean().optional(),
  wrongOnly: z.boolean().optional(),
  // Zod 默认 strip 未声明字段：漏声明会让「订正正确后自动移出」开关静默失效，
  // 也会让错题训练选择「保留」后列表仍按自动移出口径把题删掉。
  wrongAutoRemove: z.boolean().optional(),
  keyword: z.string().max(200).optional(),
  knowledgeKind: z.enum(['wrong', 'favorite', 'note']).optional(),
  activitySinceMs: z.number().int().positive().max(4_000_000_000_000).optional(),
  activityUntilMs: z.number().int().positive().max(4_000_000_000_000).optional()
});

export const listQuestionsReqSchema: z.ZodType<ListQuestionsReq> = z.object({
  page: z.number().int().min(1),
  pageSize: z.number().int().min(1).max(200),
  filters: questionFiltersSchema,
  sort: z
    .enum(['created_desc', 'created_asc', 'difficulty_asc', 'difficulty_desc'])
    .optional()
});

export const exportQuestionsReqSchema: z.ZodType<ExportQuestionsReq> = z.object({
  format: z.enum(['json', 'csv']),
  scope: z.enum(['all', 'filtered']).optional(),
  filters: questionFiltersSchema.optional()
});

export const questionDetailReqSchema = z.object({ id: z.string().min(1).max(64) });

export const saveQuestionReqSchema: z.ZodType<SaveQuestionReq> = z.object({
  id: z.string().min(1).max(64).optional(),
  type: z.enum(QUESTION_TYPES),
  stem: z.string().min(1).max(10_000_000),
  options: z.record(z.string().max(10_000_000)).nullable(),
  correctAnswer: z.union([z.string().max(200_000), z.array(z.string().max(50_000))]),
  explanation: z.string().max(10_000_000),
  module: z.enum(EXAM_MODULES),
  subModule: z.string().max(200),
  difficulty: z.number().int().min(1).max(5),
  source: z.string().max(200),
  year: z.number().int().min(1900).max(2100).nullable(),
  cognitiveLevel: z.enum(COGNITIVE_LEVELS).nullable(),
  material: z.string().max(10_000_000).nullable(),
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

export const importParseFileReqSchema = z.object({
  path: z.string().min(1).max(1000),
  fileToken: z.string().min(8).max(128)
});

export const importRemapCsvReqSchema = z.object({
  stagingToken: z.string().min(8).max(64),
  mapping: z.record(z.string().max(40))
});

export const importExecuteReqSchema: z.ZodType<ImportExecuteReq> = z.object({
  stagingToken: z.string().min(8).max(64),
  strategy: z.enum(IMPORT_STRATEGIES),
  mapping: z.record(z.string().max(40)).optional(),
  preserveUserTags: z.boolean().optional()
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
const composePoolScope = z.enum(['auto', 'topic', 'paper']).optional();
const composeFilterShape = {
  yearFrom: composeYearFrom,
  yearTo: z.number().int().min(1900).max(2100).optional(),
  difficultyMin: z.number().int().min(1).max(5).optional(),
  difficultyMax: z.number().int().min(1).max(5).optional(),
  regions: z.array(z.string().max(50)).max(100).optional(),
  imageOnly: z.boolean().optional(),
  excludeRecentDays: z.number().int().min(0).max(3650).optional(),
  seed: z.number().int().optional()
};
export const composeConfigSchema: z.ZodType<ComposeConfig> = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('module_balance'),
    moduleCounts: z.record(z.number().int().min(1).max(500)).refine(
      (obj) => Object.keys(obj).length > 0,
      { message: 'moduleCounts 不能为空' }
    ),
    yearFrom: composeYearFrom,
    poolScope: composePoolScope,
    excludeRecentDays: z.number().int().min(0).max(3650).optional(),
    avoidDone: z.boolean().optional(),
    strictCount: z.boolean().optional(),
    subModuleCounts: z
      .record(z.record(z.number().int().min(0).max(500)))
      .optional(),
    seed: z.number().int().optional()
  }),
  z.object({
    mode: z.literal('difficulty_gradient'),
    totalQuestions: z.number().int().min(1).max(500),
    ratio: difficultyRatio,
    modules: z.array(z.enum(EXAM_MODULES)).optional(),
    yearFrom: composeYearFrom,
    poolScope: composePoolScope,
    excludeRecentDays: z.number().int().min(0).max(3650).optional(),
    seed: z.number().int().optional()
  }),
  z.object({
    mode: z.literal('weakness'),
    totalQuestions: z.number().int().min(1).max(500),
    weaknesses: z.array(weaknessInput).max(20),
    yearFrom: composeYearFrom,
    poolScope: composePoolScope,
    excludeRecentDays: z.number().int().min(0).max(3650).optional(),
    seed: z.number().int().optional()
  }),
  z.object({
    mode: z.literal('wrong_variation'),
    totalQuestions: z.number().int().min(1).max(500),
    wrongQuestionIds: z.array(z.string().min(1).max(64)).min(1).max(2000),
    includeOriginal: z.boolean().optional(),
    yearFrom: composeYearFrom,
    poolScope: composePoolScope,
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
    order: z.enum(['shuffle', 'module']).optional(),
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
    ...composeFilterShape
  }),
  z.object({
    mode: z.literal('topic'),
    targets: z
      .array(
        z.object({
          module: z.enum(EXAM_MODULES),
          subModule: z.string().max(200),
          count: z.number().int().min(1).max(500)
        })
      )
      .min(1)
      .max(200),
    scope: z.enum(['all', 'undone', 'wrong']).optional(),
    ...composeFilterShape
  })
]);

/* ============================== 会话 ============================== */

export const sessionStartReqSchema: z.ZodType<SessionStartReq> = z.object({
  mode: z.enum(SESSION_MODES),
  title: z.string().min(1).max(200),
  questionIds: z.array(z.string().min(1).max(64)).min(1).max(500),
  durationSeconds: z.number().int().min(120).max(24 * 3600).optional(),
  paperConfig: composeConfigSchema.optional(),
  gradingMode: z.enum(['immediate', 'deferred']).optional(),
  // 集合开练来源（错题/收藏/笔记）。Zod object 默认 strip 未声明字段：
  // 漏声明会让 collectionKind 静默消失，错题训练答对后不再询问是否移出错题本。
  collectionKind: z.enum(KNOWLEDGE_KINDS).optional()
});

export const saveAnswerReqSchema: z.ZodType<SaveAnswerReq> = z.object({
  sessionId: z.string().min(1).max(64),
  questionId: z.string().min(1).max(64),
  userAnswer: z.union([z.string().max(5000), z.array(z.string().max(50)), z.null()]),
  timeSpentSeconds: z.number().min(0).max(24 * 3600),
  markedUncertain: z.boolean(),
  markedFavorite: z.boolean(),
  // 错因收敛为预定义枚举（UI 仅提供这些标签；防止任意字符串污染错因统计）
  errorReasonTag: z.enum(ERROR_REASON_TAGS).nullable().optional(),
  favoriteChanged: z.boolean().optional(),
  uncertainChanged: z.boolean().optional(),
  deferGrading: z.boolean().optional(),
  clearAnswer: z.boolean().optional()
});

export const sessionSetErrorReasonReqSchema = z.object({
  sessionId: z.string().min(1).max(64),
  questionId: z.string().min(1).max(64),
  errorReasonTag: z.enum(ERROR_REASON_TAGS).nullable()
});

export const sessionFinishReqSchema = z.object({
  sessionId: z.string().min(1).max(64),
  pausedTotalMs: z.number().int().min(0).max(31_536_000_000).optional()
});
export const sessionGetReqSchema = z.object({ id: z.string().min(1).max(64) });
export const sessionSetPausedReqSchema = z.object({
  id: z.string().min(1).max(64),
  paused: z.boolean()
});
/** 批量删除练习场次：单次上限 500，防止一条 IPC 造成长时间阻塞 */
export const sessionDeleteReqSchema = z.object({
  ids: z.array(z.string().min(1).max(64)).min(1).max(500)
});

export const wrongPoolReqSchema = z.object({ limit: z.number().int().min(1).max(1000) });

/** 整卷开练：paperId 优先（按 paper_questions 顺序）；旧客户端可继续传 source */
export const paperSourceReqSchema: z.ZodType<{
  paperId?: string | undefined;
  source?: string | undefined;
  durationSeconds?: number | undefined;
}> = z
  .object({
    paperId: z.string().min(1).max(80).optional(),
    source: z.string().min(1).max(200).optional(),
    durationSeconds: z.number().int().min(120).max(24 * 3600).optional()
  })
  .refine((value) => value.paperId !== undefined || value.source !== undefined, {
    message: 'paperId / source 至少提供一个'
  });

/** 组卷并开始：在 ComposeConfig 之上叠加可选倒计时 / 判分模式 */
export const composeAndStartReqSchema: z.ZodType<
  ComposeConfig & {
    durationSeconds?: number | undefined;
    gradingMode?: 'immediate' | 'deferred' | undefined;
  }
> = z.intersection(
  composeConfigSchema,
  z.object({
    durationSeconds: z.number().int().min(120).max(24 * 3600).optional(),
    gradingMode: z.enum(['immediate', 'deferred']).optional()
  })
);

/* ============================== AI ============================== */

export const aiSetConfigReqSchema: z.ZodType<SaveAiConfigReq> = z.object({
  provider: z.enum(AI_PROVIDERS),
  baseUrl: z.string().url().max(300),
  model: z.string().min(1).max(100),
  apiKey: z.string().max(500),
  clearApiKey: z.boolean().optional()
}).refine((value) => !(value.clearApiKey === true && value.apiKey.length > 0), {
  message: '清除密钥时不能同时提交新密钥'
});

export const aiExplainReqSchema = z.object({
  questionId: z.string().min(1).max(64),
  sessionId: z.string().min(1).max(64).optional(),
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

/** 开始专题练习 */
export const drillStartReqSchema = z.object({
  id: z.string().min(1).max(64)
});

/** GitHub 私有仓库配置：repo 支持 owner/repo 或完整 URL；token 留空保持旧值 */
export const contentRepoConfigReqSchema: z.ZodType<SaveContentRepoConfigReq> = z.object({
  repo: z.string().min(1).max(300),
  branch: z.string().min(1).max(100),
  path: z.string().max(300),
  token: z.string().max(500).optional()
});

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
    keyword: z.string().max(200).optional(),
    module: z.enum(EXAM_MODULES).optional(),
    sinceMs: z.number().int().positive().max(4_000_000_000_000).optional(),
    untilMs: z.number().int().positive().max(4_000_000_000_000).optional()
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

/** 草稿列表按题目 id 查询（契约字段是 questionId，不是通用的 id） */
export const essayListDraftsReqSchema = z.object({ questionId: z.string().min(1).max(64) });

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

/**
 * settings:get/set 的键白名单（P0-3 边界修复）：
 * 渲染进程只允许读写自己的 UI 偏好键；系统键（ai.config / ai.apiKey.enc / essay:highlights:* /
 * draft:* / goals 等）一律拒绝——否则渲染层可覆写加密密钥配置或业务数据。
 */
const SETTINGS_KEY_ALLOWLIST = /^(appearance|theme|fontSize|viewMode|ui\.[a-zA-Z0-9_.-]+|practice\.[a-zA-Z0-9_.-]+)$/;

export const kvGetReqSchema: z.ZodType<KvGetReq> = z.object({
  key: z.string().min(1).max(200).regex(SETTINGS_KEY_ALLOWLIST, '该设置键不允许从界面读取')
});

export const kvSetReqSchema: z.ZodType<KvSetReq> = z.object({
  key: z.string().min(1).max(200).regex(SETTINGS_KEY_ALLOWLIST, '该设置键不允许从界面写入'),
  value: z.string().max(2_000_000)
});

/* ============================== 学习目标 ============================== */

const moduleTargetsSchema = z.record(
  z.enum(EXAM_MODULES),
  z.number().min(0).max(1)
);

export const saveStudyGoalReqSchema = z.object({
  targetScore: z.number().int().min(1).max(100),
  moduleTargets: moduleTargetsSchema,
  examDate: z.number().int().positive().nullable()
});

export const scoreTrendReqSchema = z.object({
  limit: z.number().int().min(1).max(1000).optional(),
  days: z.number().int().min(1).max(3650).optional()
});

/* ============================== 草稿纸笔迹 ============================== */

export const draftGetReqSchema = z.object({ sessionId: z.string().min(1).max(64) });
export const draftSetReqSchema = z.object({
  sessionId: z.string().min(1).max(64),
  value: z.string().max(2_000_000)
});

export const openFileReqSchema: z.ZodType<OpenFileReq> = z.object({
  title: z.string().max(100),
  extensions: z.array(z.string().min(1).max(10)).max(10),
  includeContent: z.boolean().optional()
});

/* ============================== 注册表 ============================== */

export type ReqSchema = z.ZodType<IpcContract[IpcChannel]['req']>;

/**
 * 每个通道的 schema 精确映射到自己的请求类型（而不是统一退化为 IpcContract 全通道 Req 的联合）。
 * 这样调用方 `reqSchemas['session:start'].parse(...)` 拿到的就是 SessionStartReq，
 * 字段访问有类型保障；register.ts 的通用循环仍可按 IpcChannel 索引。
 */
export const reqSchemas: { [K in IpcChannel]: z.ZodType<IpcContract[K]['req']> } = {
  'question:list': listQuestionsReqSchema,
  'question:detail': questionDetailReqSchema,
  'question:save': saveQuestionReqSchema,
  'question:delete': deleteQuestionsReqSchema,
  'question:dedupeScan': emptyObject,
  'question:mergeDuplicates': mergeDuplicatesReqSchema,
  'question:history': questionHistoryReqSchema,
  'question:export': exportQuestionsReqSchema,
  'tag:list': emptyObject,
  'tag:create': tagCreateReqSchema,
  'import:parseFile': importParseFileReqSchema,
  'import:remapCsv': importRemapCsvReqSchema,
  'import:execute': importExecuteReqSchema,
  'import:batches': z.object({ limit: z.number().int().min(1).max(500).optional() }),
  'import:deleteBatch': z.object({ batchId: z.string().min(1).max(64) }),
  'session:start': sessionStartReqSchema,
  'session:saveAnswer': saveAnswerReqSchema,
  'session:setErrorReason': sessionSetErrorReasonReqSchema,
  'session:finish': sessionFinishReqSchema,
  'session:get': sessionGetReqSchema,
  'session:setPaused': sessionSetPausedReqSchema,
  'session:summary': sessionGetReqSchema,
  'session:list': z.object({
    page: z.number().int().min(1),
    pageSize: z.number().int().min(1).max(200),
    // 背题模式已于 schema v14 移除：不再接受 kind='study'（历史上恒返回空集，属契约欺骗）
    kind: z.enum(['all', 'practice', 'paper', 'drill']).optional(),
    sinceMs: z.number().int().positive().max(4_000_000_000_000).optional(),
    untilMs: z.number().int().positive().max(4_000_000_000_000).optional(),
    hideEmpty: z.boolean().optional()
  }),
  'session:delete': sessionDeleteReqSchema,
  'paper:compose': composeConfigSchema,
  'paper:composeAndStart': composeAndStartReqSchema,
  'paper:wrongPool': wrongPoolReqSchema,
  'paper:sources': emptyObject,
  'paper:listSources': emptyObject,
  'paper:startSource': paperSourceReqSchema,
  'paper:detail': z.object({ paperId: z.string().min(1).max(80) }),
  'paper:openPdf': z.object({ paperId: z.string().min(1).max(80) }),
  'source:library': emptyObject,
  'source:stats': emptyObject,
  'source:setRoot': z.object({ root: z.string().min(1).max(1000) }),
  'source:pickRoot': emptyObject,
  'source:refreshIndex': emptyObject,
  'source:importPapers': z.object({
    paperIds: z.array(z.number().int().positive()).min(1).max(1000)
  }),
  'source:cancelImport': emptyObject,
  'source:audit': z.object({
    questionId: z.string().min(1).max(64).optional(),
    repair: z.boolean().optional()
  }),
  'analytics:moduleSummary': days,
  'analytics:errorDistribution': errorDistReqSchema,
  'analytics:subModuleHeatmap': days,
  'analytics:subModuleCatalog': emptyObject,
  'wrongbook:setOverride': z.object({
    questionId: z.string().min(1).max(64),
    state: z.enum(['kept', 'removed']).nullable()
  }),
  'analytics:knowledgeCounts': z.object({
    kind: z.enum(KNOWLEDGE_KINDS),
    sinceMs: z.number().int().positive().max(4_000_000_000_000).optional(),
    untilMs: z.number().int().positive().max(4_000_000_000_000).optional(),
    wrongAutoRemove: z.boolean().optional()
  }),
  'session:startByScope': z.object({
    kind: z.enum(KNOWLEDGE_KINDS),
    module: z.enum(EXAM_MODULES).optional(),
    subModule: z.string().max(200).optional(),
    sinceMs: z.number().int().positive().max(4_000_000_000_000).optional(),
    untilMs: z.number().int().positive().max(4_000_000_000_000).optional(),
    wrongAutoRemove: z.boolean().optional(),
    order: z.enum(SCOPE_ORDERS).optional()
  }),
  'analytics:scoreDistribution': z.object({ sessionId: z.string().min(1).max(64).optional() }),
  'analytics:sessionScore': z.object({ sessionId: z.string().min(1).max(64) }),
  'analytics:radar': days,
  'analytics:overview': emptyObject,
  'analytics:moduleGaps': days,
  'analytics:scoreTrend': scoreTrendReqSchema,
  'goals:get': emptyObject,
  'goals:set': saveStudyGoalReqSchema,
  'taxonomy:alignSuggestions': emptyObject,
  'taxonomy:applyAlignment': z.object({
    renames: z
      .array(
        z.object({
          from: z.string().min(1).max(200),
          to: z.string().min(1).max(200),
          module: z.enum(EXAM_MODULES).optional(),
          fromModule: z.enum(EXAM_MODULES).optional(),
          toModule: z.enum(EXAM_MODULES).optional()
        })
      )
      .min(1)
      .max(500)
  }),
  'taxonomy:byModule': z.object({ module: z.enum(EXAM_MODULES) }),
  'ai:getConfig': emptyObject,
  'ai:setConfig': aiSetConfigReqSchema,
  'ai:diagnose': days,
  'ai:cancel': emptyObject,
  'ai:explainQuestion': aiExplainReqSchema,
  'ai:analysisHistory': pageReq,
  'drill:generate': generateDrillReqSchema,
  'drill:list': emptyObject,
  'drill:get': drillGetReqSchema,
  'drill:updateStatus': drillUpdateStatusReqSchema,
  'drill:delete': drillGetReqSchema,
  'drill:start': drillStartReqSchema,
  'notes:list': notesListReqSchema,
  'notes:get': drillGetReqSchema,
  'notes:save': saveNoteReqSchema,
  'notes:delete': deleteQuestionsReqSchema,
  'notes:export': drillGetReqSchema,
  'notes:exportAll': emptyObject,
  'essay:saveDraft': saveEssayDraftReqSchema,
  'essay:listDrafts': essayListDraftsReqSchema,
  'essay:getDraft': drillGetReqSchema,
  'essay:evaluate': drillGetReqSchema,
  'essay:getHighlights': getHighlightsReqSchema,
  'essay:saveHighlights': saveHighlightsReqSchema,
  'settings:get': kvGetReqSchema,
  'settings:set': kvSetReqSchema,
  'draft:get': draftGetReqSchema,
  'draft:set': draftSetReqSchema,
  'db:backup': emptyObject,
  'db:restore': emptyObject,
  'userdata:conflictStatus': emptyObject,
  'userdata:resolveConflict': resolveUserDataConflictReqSchema,
  'app:openDataDir': emptyObject,
  'dialog:openFile': openFileReqSchema,
  'app:info': emptyObject,
  'app:beep': emptyObject,
  'app:closeRecovery': closeRecoveryReqSchema,
  'content:status': emptyObject,
  'content:ensureBundled': emptyObject,
  'content:pickPack': emptyObject,
  'content:restoreFromBundle': emptyObject,
  'content:repoConfigGet': emptyObject,
  'content:repoConfigSet': contentRepoConfigReqSchema,
  'content:repoImport': emptyObject,
  'content:cancel': emptyObject,
  'shenlun:listPapers': emptyObject,
  'shenlun:importPaper': z.object({ paperId: z.string().min(1).max(100) }),
  'recovery:restoreBackup': emptyObject
};

/** 统一校验错误 */
export class IpcValidationError extends Error {
  constructor(channel: string, issues: string) {
    super(`IPC 参数校验失败 [${channel}]: ${issues}`);
    this.name = 'IpcValidationError';
  }
}
