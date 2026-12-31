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
  ContentImportResult,
  ContentPackPaper,
  ContentProgress,
  ContentRepoConfigView,
  DedupeGroup,
  ErrorDistScope,
  ErrorDistributionItem,
  ErrorReasonTag,
  EssayDraft,
  EssayDraftMeta,
  ImportParseResult,
  ImportProgress,
  ExamModule,
  ImportBatchView,
  ImportStrategy,
  ImportSummary,
  KnowledgeCountRow,
  KnowledgeKind,
  ModuleGoalGap,
  ModuleSummary,
  Note,
  NoteSummary,
  NoteTargetType,
  OkRes,
  PaperDetail,
  SourceAuditResult,
  SourceImportProgress,
  SourceImportResult,
  SourceLibraryOverview,
  SourceLibraryStats,
  OverviewStats,
  PageReq,
  PageRes,
  PaperSourceSummary,
  PracticeSession,
  PracticeSessionSummary,
  Question,
  QuestionHistory,
  QuestionSummary,
  RecoveryStatus,
  SaveAiConfigReq,
  SaveAnswerReq,
  SaveContentRepoConfigReq,
  SaveAnswerRes,
  SaveStudyGoalReq,
  ScoreDistribution,
  ScoreTrendPoint,
  SessionScoreResult,
  ScopeOrder,
  SessionFinishRes,
  SessionMode,
  SpecialDrill,
  StudyGoal,
  SubModuleHeatRow,
  SubModuleCatalogRow,
  Tag,
  TagHeatRow,
  UserDataConflictStatus
} from '@shared/types';

/* ============================== 请求类型 ============================== */

/** 考点对齐建议视图（与 services/taxonomyService 的 AlignmentSuggestion 同形） */
export interface AlignmentSuggestion {
  current: string;
  /** 该名称当前所属模块（跨模块对齐必须用它定位源题） */
  currentModule: ExamModule;
  questionCount: number;
  suggestedPath: string[] | null;
  suggestedModule: ExamModule | null;
  confidence: number;
  reason: 'exact' | 'contains' | 'similar' | 'none';
}

/** 标准考点视图（扁平化行，供 UI 选择器） */
export interface TaxonomyEntryView {
  module: ExamModule;
  path: string[];
  name: string;
  depth: number;
}

export interface ListQuestionsReq extends PageReq {
  filters: {
    /** topic=只含专题题库（排除历年试卷题）；paper=只看试卷题；all/缺省=全部 */
    scope?: 'topic' | 'paper' | 'all' | undefined;
    modules?: string[] | undefined;
    types?: string[] | undefined;
    difficultyMin?: number | undefined;
    difficultyMax?: number | undefined;
    year?: number | undefined;
    source?: string | undefined;
    /** true=只看图片题，false=只看无图题，undefined=全部 */
    hasImages?: boolean | undefined;
    subModule?: string | undefined;
    tagIds?: string[] | undefined;
    hasNote?: boolean | undefined;
    favoriteOnly?: boolean | undefined;
    wrongOnly?: boolean | undefined;
    /** 错题列表口径：true（默认）=最近一次答对即移出；false=曾错即保留。必须与 analytics 同口径 */
    wrongAutoRemove?: boolean | undefined;
    keyword?: string | undefined;
    /** 错题/收藏/笔记列表按「录入时间」过滤：按 kind 对应的最新事件时间 */
    knowledgeKind?: 'wrong' | 'favorite' | 'note' | undefined;
    activitySinceMs?: number | undefined;
    activityUntilMs?: number | undefined;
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
  /** 打开详情时回源校验/修复的结果；没有发现问题时为 null */
  repair: SourceAuditResult | null;
}

/** 题库导出请求：scope=all 导出全库；scope=filtered 按 filters 导出当前筛选结果（与 question:list 同口径） */
export interface ExportQuestionsReq {
  format: 'json' | 'csv';
  scope?: 'all' | 'filtered' | undefined;
  filters?: ListQuestionsReq['filters'] | undefined;
}

export interface ExportQuestionsRes {
  /** null 表示用户在保存对话框中取消（不是错误） */
  savedPath: string | null;
  count: number;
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

/** 练习历史筛选：kind=全部/练习/试卷/专题练习；时间按开始时间过滤。背题模式已于 schema v14 移除，无 'study' */
export interface SessionListReq extends PageReq {
  kind?: 'all' | 'practice' | 'paper' | 'drill' | undefined;
  sinceMs?: number | undefined;
  untilMs?: number | undefined;
  /** 只列出真正开始作答过的场次：组卷后未答一题就离开/交卷的空白场次不进练习历史 */
  hideEmpty?: boolean | undefined;
}

export interface SessionStartReq {
  mode: SessionMode;
  title: string;
  questionIds: string[];
  durationSeconds?: number | undefined;
  paperConfig?: ComposeConfig | undefined;
  /** 判分模式：真题卷 deferred = 交卷后统一判分；缺省 immediate */
  gradingMode?: 'immediate' | 'deferred' | undefined;
  /** 集合开练来源（错题/收藏/笔记） */
  collectionKind?: KnowledgeKind | undefined;
}

export interface SessionGetRes {
  session: PracticeSession;
  questions: Question[];
  records: AnswerRecordView[];
  /** 每题全局收藏/存疑状态，不因新会话没有该 session 的记录而丢失 */
  flags: Record<string, { favorite: boolean; uncertain: boolean }>;
}

/** 会话聚合计数（轻量：只回计数与状态，不带题目与作答记录） */
export interface SessionSummaryRes {
  sessionId: string;
  answeredCount: number;
  correctCount: number;
  /** 有客观判分的作答数（得分分母） */
  judgedCount: number;
  totalQuestions: number;
  finishedAt: number | null;
}

export interface NotesListReq extends PageReq {
  filters: {
    targetType?: NoteTargetType | undefined;
    questionId?: string | undefined;
    keyword?: string | undefined;
    /** F-15：按题目模块筛选（只匹配挂在 question 上的笔记） */
    module?: ExamModule | undefined;
    /** F-15：按笔记最近更新时间（updated_at）筛选 */
    sinceMs?: number | undefined;
    untilMs?: number | undefined;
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
  /** 主进程签发的一次性文件读取凭证；import:parseFile 必须携带 */
  fileToken: string | null;
}

export interface ImportExecuteReq {
  /** 主进程暂存区令牌（import:parseFile 返回）；完整数据不再经渲染层中转 */
  stagingToken: string;
  strategy: ImportStrategy;
  /** CSV 导入必填：最终列映射（execute 时主进程现场按映射解析） */
  mapping?: Record<string, string> | undefined;
  /**
   * overwrite 策略的标签语义（仅 overwrite 时生效）：
   * - true（默认）：保留用户手工挂的标签，叠加导入文件中的标签（合并）
   * - false：清空旧标签，以导入文件中的标签为准（替换，与编辑器保存语义一致）
   */
  preserveUserTags?: boolean | undefined;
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

export interface AppDataReadyPayload {
  action: 'none' | 'imported' | 'failed' | 'conflict';
  detail?: string | undefined;
}

export interface IpcEventContract {
  'import:progress': ImportProgress;
  /** 内容包校验 / 下载 / 导入进度（恢复页与设置页共用） */
  'content:progress': ContentProgress;
  /** 地区源题库导入进度（题数 / 套数 / 实测速度） */
  'source:progress': SourceImportProgress;
  /** 个人数据缓存初始化完成（启动后台任务；失败不阻塞界面） */
  'app:dataReady': AppDataReadyPayload;
  /**
   * 关闭前保存失败：主进程已把窗口最小化并保持运行（不会自动退出）。
   * 渲染层据此显示非模态提示，提供「重试保存 / 不保存直接退出」。
   */
  'app:closeSaveFailed': { message: string };
}

export const IPC_EVENT_CHANNELS = [
  'import:progress',
  'content:progress',
  'source:progress',
  'app:dataReady',
  'app:closeSaveFailed'
] as const;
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
  /** 题库导出（JSON / CSV；JSON 可直接被 import:parseFile 重新导入） */
  'question:export': { req: ExportQuestionsReq; res: ExportQuestionsRes };
  'tag:list': { req: Record<string, never>; res: { tags: Tag[] } };
  'tag:create': { req: { name: string; category: string }; res: { tag: Tag } };

  /* 导入 */
  'import:parseFile': { req: { path: string; fileToken: string }; res: ImportParseResult };
  'import:remapCsv': { req: ImportRemapCsvReq; res: ImportParseResult };
  'import:execute': { req: ImportExecuteReq; res: ImportSummary };
  /** 导入批次列表（可追溯/审计） */
  'import:batches': { req: { limit?: number | undefined }; res: { batches: ImportBatchView[] } };
  /** 按批次删除题目（撤销一批错误导入；走级联清洗） */
  'import:deleteBatch': { req: { batchId: string }; res: { deleted: number } };

  /* 练习会话 */
  'session:start': { req: SessionStartReq; res: { sessionId: string; startedAt: number } };
  'session:saveAnswer': { req: SaveAnswerReq; res: SaveAnswerRes };
  /** 交卷/复盘后补写错因（只改标记，不修改答案/判分） */
  'session:setErrorReason': {
    req: {
      sessionId: string;
      questionId: string;
      errorReasonTag: ErrorReasonTag | null;
    };
    res: OkRes;
  };
  'session:finish': {
    req: {
      sessionId: string;
      /** 渲染层累计的暂停时长（毫秒）：总用时扣除暂停段，与做题页计时器口径一致 */
      pausedTotalMs?: number | undefined;
    };
    res: SessionFinishRes;
  };
  'session:get': { req: { id: string }; res: SessionGetRes };
  /** 持久化暂停/恢复状态（离开做题页/重开应用后仍能恢复） */
  'session:setPaused': { req: { id: string; paused: boolean }; res: PracticeSession };
  'session:summary': { req: { id: string }; res: SessionSummaryRes };
  'session:list': { req: SessionListReq; res: PageRes<PracticeSessionSummary> };
  /** 批量删除练习场次（级联清理作答记录，并重算受影响题目的「最近一次作答」） */
  'session:delete': { req: { ids: string[] }; res: { deleted: number } };

  /* 组卷 */
  'paper:compose': { req: ComposeConfig; res: ComposeResult };
  'paper:composeAndStart': {
    req: ComposeConfig & {
      durationSeconds?: number | undefined;
      gradingMode?: 'immediate' | 'deferred' | undefined;
    };
    /** warnings：题量不足/避重/软上限等组卷警告，开卷前由界面展示 */
    res: { sessionId: string; warnings: string[] };
  };
  'paper:wrongPool': { req: { limit: number }; res: { questionIds: string[] } };
  'paper:sources': { req: Record<string, never>; res: { sources: string[] } };
  /** 历年试卷列表（按 source 聚合：题量 / 平均难度 / 做过次数 / 最高得分 / 最近练习状态） */
  'paper:listSources': { req: Record<string, never>; res: { papers: PaperSourceSummary[] } };
  /** 整卷开练：按模块顺序排列该 source 下的全部题目并创建会话 */
  'paper:startSource': {
    req: {
      paperId?: string | undefined;
      source?: string | undefined;
      durationSeconds?: number | undefined;
    };
    res: { sessionId: string };
  };
  /** 试卷详情：章节、卷内有序题目、完整性（缺题时自动回源补回） */
  'paper:detail': { req: { paperId: string }; res: PaperDetail };
  /** 打开原卷 PDF（系统默认阅读器）；pdf 不存在时返回中文错误 */
  'paper:openPdf': { req: { paperId: string }; res: { opened: boolean; path: string | null; error: string | null } };

  /* 地区源题库（项目内 历年试卷/题库/ 源 JSON/PDF，未导入时不可练习） */
  'source:library': { req: Record<string, never>; res: SourceLibraryOverview };
  /** 轻量统计：只返回数量，不传 7,474 套试卷明细（组卷/快速练习弹窗用） */
  'source:stats': { req: Record<string, never>; res: SourceLibraryStats };
  'source:setRoot': { req: { root: string }; res: SourceLibraryOverview };
  'source:pickRoot': { req: Record<string, never>; res: SourceLibraryOverview };
  /** 重建「粉笔题目 id -> 源 JSON」索引（回源修复用） */
  'source:refreshIndex': { req: Record<string, never>; res: { indexed: number; errors?: string[] | undefined } };
  /** 导入指定源卷（按 catalog.paperId）；失败清单逐条返回 */
  'source:importPapers': {
    req: { paperIds: number[] };
    res: SourceImportResult;
  };
  /** 取消正在进行的源卷导入（当前套完成后停止，已导入的保留） */
  'source:cancelImport': { req: Record<string, never>; res: OkRes };
  /** 回源校验/修复：默认扫描全库异常字段并修复，可限定某题 */
  'source:audit': {
    req: { questionId?: string | undefined; repair?: boolean | undefined };
    res: SourceAuditResult;
  };

  /* 分析 */
  'analytics:moduleSummary': { req: { days?: number | undefined }; res: { summaries: ModuleSummary[] } };
  'analytics:errorDistribution': { req: { days?: number | undefined; scope?: ErrorDistScope | undefined }; res: { items: ErrorDistributionItem[] } };
  'analytics:subModuleHeatmap': { req: { days?: number | undefined }; res: { rows: SubModuleHeatRow[]; tagRows: TagHeatRow[] } };
  'analytics:subModuleCatalog': { req: Record<string, never>; res: { rows: SubModuleCatalogRow[] } };
  /** 错题 / 收藏 / 笔记按知识点计数（对标粉笔「我的错题」知识树；支持时间筛选与订正开关） */
  /** 错题训练答对后的逐题保留/移出决定；state=null 清除覆盖。 */
  'wrongbook:setOverride': {
    req: {
      questionId: string;
      state: 'kept' | 'removed' | null;
    };
    res: OkRes;
  };
  'analytics:knowledgeCounts': {
    req: {
      kind: KnowledgeKind;
      sinceMs?: number | undefined;
      untilMs?: number | undefined;
      wrongAutoRemove?: boolean | undefined;
    };
    res: { rows: KnowledgeCountRow[] };
  };
  /** 按集合开练：错题 / 收藏 / 笔记，可限定模块或知识点（与计数同口径） */
  'session:startByScope': {
    req: {
      kind: KnowledgeKind;
      module?: ExamModule | undefined;
      subModule?: string | undefined;
      sinceMs?: number | undefined;
      untilMs?: number | undefined;
      wrongAutoRemove?: boolean | undefined;
      /** 出题顺序（错题本「题目排序方式」） */
      order?: ScopeOrder | undefined;
    };
    res: { sessionId: string };
  };
  'analytics:scoreDistribution': {
    req: { sessionId?: string | undefined };
    res: ScoreDistribution;
  };
  /** 单场成绩明细：按卷面章节预设分 / 题干声明分 / 模块权重计算 */
  'analytics:sessionScore': {
    req: { sessionId: string };
    res: SessionScoreResult;
  };
  'analytics:radar': { req: { days?: number | undefined }; res: { dimensions: Array<{ label: string; value: number }> } };
  'analytics:overview': { req: Record<string, never>; res: { stats: OverviewStats } };
  /** 我的 vs 目标 达成分析（粉笔用户报告页右侧知识树数据源）；只含 6 个行测模块；days 作用于 answered_at */
  'analytics:moduleGaps': { req: { days?: number | undefined }; res: { rows: ModuleGoalGap[] } };
  /** 预测分趋势（stats_snapshots 时间序列）；days = 最近 N 天内交卷的场次（按 captured_at） */
  'analytics:scoreTrend': { req: { limit?: number | undefined; days?: number | undefined }; res: { points: ScoreTrendPoint[] } };

  /* 学习目标 */
  'goals:get': { req: Record<string, never>; res: { goal: StudyGoal } };
  'goals:set': { req: SaveStudyGoalReq; res: { goal: StudyGoal } };

  /* 考点体系（命名对齐 / 自动归类） */
  /** 扫描题库现有 subModule，给出「对齐到标准考点」的建议（只建议，不改数据） */
  'taxonomy:alignSuggestions': { req: Record<string, never>; res: { suggestions: AlignmentSuggestion[] } };
  /** 批量把指定 subModule 改写为标准考点名（用户确认后执行） */
  'taxonomy:applyAlignment': {
    req: {
      renames: Array<{
        from: string;
        to: string;
        /** 兼容旧调用：来源与目标模块相同 */
        module?: ExamModule | undefined;
        /** 源题当前模块（跨模块对齐时用于精确定位） */
        fromModule?: ExamModule | undefined;
        /** 目标模块（缺省 = 源模块） */
        toModule?: ExamModule | undefined;
      }>;
    };
    res: { updated: number };
  };
  /** 某模块的标准考点清单（含层级，供选择器/参考展示） */
  'taxonomy:byModule': { req: { module: ExamModule }; res: { entries: TaxonomyEntryView[] } };

  /* AI */
  'ai:getConfig': { req: Record<string, never>; res: { config: AiConfigView } };
  'ai:setConfig': { req: SaveAiConfigReq; res: OkRes };
  'ai:diagnose': { req: { days?: number | undefined }; res: AiDiagnoseRes };
  /** F-17：取消所有在途 AI 请求（在途请求以「已取消 AI 请求」优雅降级，不重试） */
  'ai:cancel': { req: Record<string, never>; res: OkRes };
  'ai:explainQuestion': {
    req: {
      questionId: string;
      /** 当前练习会话：二刷未提交的新答案优先于历史会话旧答案 */
      sessionId?: string | undefined;
      userAnswer: string | readonly string[] | null;
      isCorrect: boolean | null;
    };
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

  /* 草稿纸笔迹（专用通道：业务数据不走通用 settings 白名单） */
  'draft:get': { req: { sessionId: string }; res: { value: string | null } };
  'draft:set': { req: { sessionId: string; value: string }; res: OkRes };

  /* 设置 / 通用 */
  'settings:get': { req: KvGetReq; res: KvGetRes };
  'settings:set': { req: KvSetReq; res: OkRes };
  'db:backup': { req: Record<string, never>; res: { savedPath: string | null } };
  /** 从备份恢复：restored=false 表示用户在打开对话框时取消（正常返回，不是错误） */
  'db:restore': { req: Record<string, never>; res: { restored: boolean; dbPath: string | null } };
  /**
   * S-6：恢复备份 / 内容包隔离重建后的「冲突待确认」状态。
   * 存在冲突期间所有自动导出被拒绝，必须由用户显式选择以桌面 JSON 或当前数据库为准。
   */
  'userdata:conflictStatus': { req: Record<string, never>; res: UserDataConflictStatus };
  'userdata:resolveConflict': {
    req: { choice: 'json' | 'db'; confirmOverwriteUserData?: boolean | undefined };
    res: {
      ok: true;
      imported?: { sessions: number; answers: number; notes: number; flags: number } | undefined;
      exported?: { counts: Record<string, number> } | undefined;
    };
  };
  'app:openDataDir': { req: Record<string, never>; res: OkRes };
  'dialog:openFile': { req: OpenFileReq; res: OpenFileRes };
  'app:info': { req: Record<string, never>; res: { info: AppInfo } };
  /** 播放系统提示音（后台导入完成等非阻塞提醒） */
  'app:beep': { req: Record<string, never>; res: OkRes };
  /**
   * 关闭保存失败后的用户选择：
   * - retry：重新保存（默认路径是最小化，不退出）
   * - forceQuit：用户明确选择“不保存直接退出”
   */
  'app:closeRecovery': { req: { action: 'retry' | 'forceQuit' }; res: OkRes };

  /* 题库内容包 / 数据库恢复 */
  /** 启动门禁：数据库健康状态 + 内置内容包/仓库配置概览 */
  'content:status': { req: Record<string, never>; res: { status: RecoveryStatus } };
  /** 校验并导入内置内容包（幂等；已导入的版本会跳过） */
  'content:ensureBundled': {
    req: Record<string, never>;
    res: { result: ContentImportResult | null; results?: ContentImportResult[] | undefined };
  };
  /** 选择一个内容包目录（manifest.json 所在目录）并导入 */
  'content:pickPack': { req: Record<string, never>; res: { result: ContentImportResult | null } };
  /** 恢复：数据库不可用时隔离旧库并用内置内容包重建题库；健康时仅补齐缺失题目 */
  'content:restoreFromBundle': {
    req: Record<string, never>;
    res: { result: ContentImportResult; results?: ContentImportResult[] | undefined };
  };
  /** GitHub 私有仓库配置（令牌加密、只写不读） */
  'content:repoConfigGet': { req: Record<string, never>; res: { config: ContentRepoConfigView } };
  'content:repoConfigSet': { req: SaveContentRepoConfigReq; res: { config: ContentRepoConfigView } };
  /** 从私有仓库下载内容包 → 校验 → 导入（健康时补齐；不健康时重建题库） */
  'content:repoImport': { req: Record<string, never>; res: { result: ContentImportResult } };
  /** 取消正在进行的校验/下载/导入 */
  'content:cancel': { req: Record<string, never>; res: OkRes };
  /** 申论历年试卷：直接读取内容包 JSON 的试卷目录（不要求先导入数据库） */
  'shenlun:listPapers': { req: Record<string, never>; res: { papers: ContentPackPaper[] } };
  /** 按需只导入一套申论卷（读取内容包 JSON 分片，写题目 + paper_questions） */
  'shenlun:importPaper': {
    req: { paperId: string };
    res: { paperId: string; imported: number; skipped: number; total: number; questionCount: number };
  };
  /** 恢复页专用：不依赖当前数据库连接，从本地备份文件恢复 */
  'recovery:restoreBackup': { req: Record<string, never>; res: { restored: boolean; dbPath: string | null } };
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
