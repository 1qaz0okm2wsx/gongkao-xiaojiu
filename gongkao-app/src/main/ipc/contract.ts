/**
 * ipc/contract.ts — 全部 IPC 通道的类型契约（提示词 2）。
 *
 * 模式参照 @number10/create-electron-ipc：
 *   type IpcContract = { 'channel': { req: Req; res: Res } }
 * - preload 通过 contextBridge 暴露窄接口 invoke<K>()，禁止直接暴露 ipcRenderer。
 * - 主进程 handler 签名与契约严格对齐，并用 Zod 对每条入参做运行时校验（schemas.ts）。
 * - 本文件只含类型与通道常量，主/渲染进程均可安全 import。
 */
import type {
  AiAnalysisRecordView,
  AiConfigView,
  AiDiagnoseRes,
  AiExplainRes,
  AnswerRecordView,
  AppInfo,
  ComposeConfig,
  ComposeResult,
  DedupeGroup,
  ErrorDistScope,
  ErrorDistributionItem,
  EssayDraft,
  EssayDraftMeta,
  ImportParseResult,
  ImportProgress,
  ExamModule,
  ImportStrategy,
  ImportSummary,
  KnowledgeCountRow,
  KnowledgeKind,
  ModuleSummary,
  Note,
  NoteSummary,
  NoteTargetType,
  OkRes,
  OverviewStats,
  PageReq,
  PageRes,
  PaperSourceSummary,
  PracticeSession,
  PracticeSessionSummary,
  Question,
  QuestionHistory,
  QuestionSummary,
  SaveAiConfigReq,
  SaveAnswerReq,
  SaveAnswerRes,
  ScoreDistribution,
  SessionFinishRes,
  SessionMode,
  SpecialDrill,
  SubModuleHeatRow,
  SubModuleCatalogRow,
  Tag
} from '@shared/types';

/* ============================== 请求类型 ============================== */

export interface ListQuestionsReq extends PageReq {
  filters: {
    modules?: string[] | undefined;
    types?: string[] | undefined;
    difficultyMin?: number | undefined;
    difficultyMax?: number | undefined;
    year?: number | undefined;
    source?: string | undefined;
    subModule?: string | undefined;
    tagIds?: string[] | undefined;
    hasNote?: boolean | undefined;
    favoriteOnly?: boolean | undefined;
    wrongOnly?: boolean | undefined;
    keyword?: string | undefined;
  };
  sort?:
    | 'created_desc'
    | 'created_asc'
    | 'difficulty_asc'
    | 'difficulty_desc'
    | undefined;
}

export interface QuestionDetailRes {
  question: Question;
  records: AnswerRecordView[];
  notes: NoteSummary[];
}

export interface SaveQuestionReq {
  id?: string | undefined;
  type: Question['type'];
  stem: string;
  options: Record<string, string> | null;
  correctAnswer: string | string[];
  explanation: string;
  module: Question['module'];
  subModule: string;
  difficulty: number;
  source: string;
  year: number | null;
  cognitiveLevel: Question['cognitiveLevel'] | null;
  material: string | null;
  groupId: string | null;
  tags: string[];
}

export interface SessionStartReq {
  mode: SessionMode;
  title: string;
  questionIds: string[];
  durationSeconds?: number | undefined;
  paperConfig?: ComposeConfig | undefined;
}

export interface SessionGetRes {
  session: PracticeSession;
  questions: Question[];
  records: AnswerRecordView[];
}

/** 会话聚合计数（轻量：只回计数与状态，不带题目与作答记录） */
export interface SessionSummaryRes {
  sessionId: string;
  answeredCount: number;
  correctCount: number;
  totalQuestions: number;
  finishedAt: number | null;
}

export interface NotesListReq extends PageReq {
  filters: {
    targetType?: NoteTargetType | undefined;
    questionId?: string | undefined;
    keyword?: string | undefined;
  };
}

export interface SaveNoteReq {
  id?: string | undefined;
  targetType: NoteTargetType;
  targetId?: string | undefined;
  title: string;
  contentMarkdown: string;
  contentJson?: string | undefined;
}

export interface SaveEssayDraftReq {
  questionId: string;
  draftContent: string;
  selfAssessmentScore?: number | undefined;
}

export interface MaterialHighlight {
  paragraphIndex: number;
  start: number;
  end: number;
}

export interface SaveHighlightsReq {
  questionId: string;
  highlights: MaterialHighlight[];
}

export interface GetHighlightsReq {
  questionId: string;
}

export interface KvGetReq {
  key: string;
}

export interface KvGetRes {
  value: string | null;
}

export interface KvSetReq {
  key: string;
  value: string;
}

export interface OpenFileReq {
  title: string;
  /** 扩展名过滤器，如 ['json', 'csv'] */
  extensions: string[];
  /** 是否回传文件内容（缺省 false 只回传 path；大文件由主进程自行读取） */
  includeContent?: boolean | undefined;
}

export interface OpenFileRes {
  path: string | null;
  content: string | null;
}

export interface ImportExecuteReq {
  /** 主进程暂存区令牌（import:parseFile 返回）；完整数据不再经渲染层中转 */
  stagingToken: string;
  strategy: ImportStrategy;
  /** CSV 导入必填：最终列映射（execute 时主进程现场按映射解析） */
  mapping?: Record<string, string> | undefined;
}

export interface ImportRemapCsvReq {
  stagingToken: string;
  mapping: Record<string, string>;
}

export interface GenerateDrillReq {
  targetModule: Question['module'];
  subModules?: string[] | undefined;
  count: number;
  useAi: boolean;
  /** 出题范围（粉笔自定义刷题面板对齐）：all=全部；undone=仅未做；wrong=仅错题（最近一次作答错误） */
  answerScope?: 'all' | 'undone' | 'wrong' | undefined;
}

/* ============================== 事件契约（主 -> 渲染） ============================== */

export interface IpcEventContract {
  'import:progress': ImportProgress;
}

export const IPC_EVENT_CHANNELS = ['import:progress'] as const;
export type IpcEventChannel = (typeof IPC_EVENT_CHANNELS)[number];

/* ============================== 契约总表 ============================== */

export interface IpcContract {
  /* 题库 */
  'question:list': { req: ListQuestionsReq; res: PageRes<QuestionSummary> };
  'question:detail': { req: { id: string }; res: QuestionDetailRes };
  'question:save': { req: SaveQuestionReq; res: { id: string } };
  'question:delete': { req: { ids: string[] }; res: { deleted: number } };
  'question:dedupeScan': { req: Record<string, never>; res: { groups: DedupeGroup[] } };
  'question:mergeDuplicates': { req: { keepId: string; removeIds: string[] }; res: OkRes };
  'question:history': { req: { id: string }; res: QuestionHistory };
  'tag:list': { req: Record<string, never>; res: { tags: Tag[] } };
  'tag:create': { req: { name: string; category: string }; res: { tag: Tag } };

  /* 导入 */
  'import:parseFile': { req: { path: string }; res: ImportParseResult };
  'import:remapCsv': { req: ImportRemapCsvReq; res: ImportParseResult };
  'import:execute': { req: ImportExecuteReq; res: ImportSummary };

  /* 练习会话 */
  'session:start': { req: SessionStartReq; res: { sessionId: string; startedAt: number } };
  'session:saveAnswer': { req: SaveAnswerReq; res: SaveAnswerRes };
  'session:finish': { req: { sessionId: string }; res: SessionFinishRes };
  'session:get': { req: { id: string }; res: SessionGetRes };
  'session:summary': { req: { id: string }; res: SessionSummaryRes };
  'session:list': { req: PageReq; res: PageRes<PracticeSessionSummary> };

  /* 组卷 */
  'paper:compose': { req: ComposeConfig; res: ComposeResult };
  'paper:composeAndStart': {
    req: ComposeConfig & { durationSeconds?: number | undefined };
    res: { sessionId: string };
  };
  'paper:wrongPool': { req: { limit: number }; res: { questionIds: string[] } };
  'paper:sources': { req: Record<string, never>; res: { sources: string[] } };
  /** 历年试卷列表（按 source 聚合：题量 / 平均难度 / 做过次数 / 最高得分 / 最近练习状态） */
  'paper:listSources': { req: Record<string, never>; res: { papers: PaperSourceSummary[] } };
  /** 整卷开练：按模块顺序排列该 source 下的全部题目并创建会话 */
  'paper:startSource': { req: { source: string }; res: { sessionId: string } };

  /* 分析 */
  'analytics:moduleSummary': { req: { days?: number | undefined }; res: { summaries: ModuleSummary[] } };
  'analytics:errorDistribution': { req: { days?: number | undefined; scope?: ErrorDistScope | undefined }; res: { items: ErrorDistributionItem[] } };
  'analytics:subModuleHeatmap': { req: { days?: number | undefined }; res: { rows: SubModuleHeatRow[] } };
  'analytics:subModuleCatalog': { req: Record<string, never>; res: { rows: SubModuleCatalogRow[] } };
  /** 错题 / 收藏 / 笔记按知识点计数（对标粉笔「我的错题」知识树） */
  'analytics:knowledgeCounts': { req: { kind: KnowledgeKind }; res: { rows: KnowledgeCountRow[] } };
  /** 按集合开练：错题 / 收藏 / 笔记，可限定模块或知识点 */
  'session:startByScope': {
    req: { kind: KnowledgeKind; module?: ExamModule | undefined; subModule?: string | undefined };
    res: { sessionId: string };
  };
  'analytics:scoreDistribution': {
    req: { sessionId?: string | undefined };
    res: ScoreDistribution;
  };
  'analytics:radar': { req: { days?: number | undefined }; res: { dimensions: Array<{ label: string; value: number }> } };
  'analytics:overview': { req: Record<string, never>; res: { stats: OverviewStats } };

  /* AI */
  'ai:getConfig': { req: Record<string, never>; res: { config: AiConfigView } };
  'ai:setConfig': { req: SaveAiConfigReq; res: OkRes };
  'ai:diagnose': { req: { days?: number | undefined }; res: AiDiagnoseRes };
  'ai:explainQuestion': {
    req: { questionId: string; userAnswer: string | readonly string[] | null; isCorrect: boolean | null };
    res: AiExplainRes;
  };
  'ai:analysisHistory': { req: PageReq; res: PageRes<AiAnalysisRecordView> };

  /* 专题练习 */
  'drill:generate': { req: GenerateDrillReq; res: { drill: SpecialDrill; warnings: string[] } };
  'drill:list': { req: Record<string, never>; res: { drills: SpecialDrill[] } };
  'drill:get': { req: { id: string }; res: { drill: SpecialDrill; questions: QuestionSummary[] } };
  'drill:updateStatus': { req: { id: string; status: SpecialDrill['status'] }; res: OkRes };
  'drill:delete': { req: { id: string }; res: OkRes };
  'drill:start': { req: { id: string }; res: { sessionId: string } };

  /* 笔记 */
  'notes:list': { req: NotesListReq; res: PageRes<NoteSummary> };
  'notes:get': { req: { id: string }; res: { note: Note } };
  'notes:save': { req: SaveNoteReq; res: { id: string } };
  'notes:delete': { req: { ids: string[] }; res: { deleted: number } };
  'notes:export': { req: { id: string }; res: { savedPath: string | null } };
  'notes:exportAll': { req: Record<string, never>; res: { count: number; savedPath: string | null } };

  /* 申论 */
  'essay:saveDraft': { req: SaveEssayDraftReq; res: { draftId: string } };
  'essay:listDrafts': { req: { questionId: string }; res: { drafts: EssayDraftMeta[] } };
  'essay:getDraft': { req: { id: string }; res: { draft: EssayDraft } };
  'essay:evaluate': { req: { id: string }; res: AiExplainRes };
  'essay:getHighlights': { req: GetHighlightsReq; res: { highlights: MaterialHighlight[] } };
  'essay:saveHighlights': { req: SaveHighlightsReq; res: OkRes };

  /* 设置 / 通用 */
  'settings:get': { req: KvGetReq; res: KvGetRes };
  'settings:set': { req: KvSetReq; res: OkRes };
  'db:backup': { req: Record<string, never>; res: { savedPath: string | null } };
  'app:openDataDir': { req: Record<string, never>; res: OkRes };
  'dialog:openFile': { req: OpenFileReq; res: OpenFileRes };
  'app:info': { req: Record<string, never>; res: { info: AppInfo } };
}

export type IpcChannel = keyof IpcContract;

/* ============================== Preload 暴露的窄接口 ============================== */

export interface IpcApi {
  invoke<K extends IpcChannel>(channel: K, payload: IpcContract[K]['req']): Promise<IpcContract[K]['res']>;
  on<K extends IpcEventChannel>(
    channel: K,
    listener: (payload: IpcEventContract[K]) => void
  ): () => void;
}
