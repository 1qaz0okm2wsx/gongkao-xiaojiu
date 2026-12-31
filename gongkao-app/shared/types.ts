/**
 * shared/types.ts — 主进程 / 渲染进程共享的全部领域类型与 DTO。
 *
 * 约定：
 * - 所有枚举用 `as const` 对象 + 推导类型（便于 IPC 序列化），禁止 TS enum。
 * - 所有 IPC 通道的请求/响应类型都在此文件或 ipc/contract.ts 显式声明。
 * - JSON 存储字段（options / correctAnswer / paperConfig 等）在 DTO 层面就是解析后的对象，
 *   由主进程负责序列化 / 反序列化，渲染进程永远接触不到原始 JSON 字符串。
 */

/* ============================== 枚举常量 ============================== */

/** 题目类型 */
export const QUESTION_TYPES = [
  'single_choice',
  'multiple_choice',
  'true_false',
  'fill_blank',
  'subjective',
  'essay'
] as const;
export type QuestionType = (typeof QUESTION_TYPES)[number];

/**
 * 主观题：不做自动判分，不能进入客观题得分分母。
 * 判分、成绩统计、会话恢复必须共用这一口径；此前只判断 essay，导致 subjective
 * 被算进客观题满分（纯主观场次显示 0 分）。
 */
export function isSubjectiveQuestionType(type: QuestionType): boolean {
  return type === 'subjective' || type === 'essay';
}

/** 行测模块 */
export const XINGCE_MODULES = [
  'verbal',
  'quantitative',
  'judgment',
  'data_analysis',
  'common_knowledge',
  'political_theory'
] as const;
export type XingceModule = (typeof XINGCE_MODULES)[number];

/** 申论模块 */
export const SHENLUN_MODULES = [
  'shenlun_summary',
  'shenlun_analysis',
  'shenlun_countermeasure',
  'shenlun_essay',
  'shenlun_practical_writing'
] as const;
export type ShenlunModule = (typeof SHENLUN_MODULES)[number];

/** 全部考试模块 = 行测 + 申论 */
export const EXAM_MODULES = [...XINGCE_MODULES, ...SHENLUN_MODULES] as const;
export type ExamModule = (typeof EXAM_MODULES)[number];

/**
 * 真题卷「卷面模块顺序」（对标国考 / 省考行测卷面）：
 * 政治理论 → 常识判断 → 言语理解 → 数量关系 → 判断推理 → 资料分析，申论模块排最后。
 * 注意它与 EXAM_MODULES（UI 展示顺序，言语在前）不同——真题卷整卷抽取按卷面顺序分节时用本常量。
 */
export const PAPER_MODULE_ORDER: readonly ExamModule[] = [
  'political_theory',
  'common_knowledge',
  'verbal',
  'quantitative',
  'judgment',
  'data_analysis',
  ...SHENLUN_MODULES
];

/** 认知层级（布鲁姆简化版） */
export const COGNITIVE_LEVELS = ['remember', 'understand', 'apply', 'analyze'] as const;
export type CognitiveLevel = (typeof COGNITIVE_LEVELS)[number];

/** 练习模式 */
// F19-8：移除从未实现的自适应模式枚举（组卷引擎无此模式，UI 也不提供），避免文档/类型宣称实际不存在的功能
export const SESSION_MODES = ['sequential', 'random', 'paper', 'special_drill'] as const;
export type SessionMode = (typeof SESSION_MODES)[number];

/** 组卷模式 */
export const COMPOSE_MODES = [
  'module_balance',
  'difficulty_gradient',
  'weakness',
  'wrong_variation',
  'real_paper',
  'sub_module',
  'topic'
] as const;
export type ComposeMode = (typeof COMPOSE_MODES)[number];

/** 错因标签 */
export const ERROR_REASON_TAGS = [
  '审题失误',
  '知识点遗忘',
  '计算错误',
  '方法不当',
  '时间不足',
  '蒙对'
] as const;
export type ErrorReasonTag = (typeof ERROR_REASON_TAGS)[number];

/** 笔记关联目标类型 */
export const NOTE_TARGET_TYPES = ['question', 'module', 'essay_material', 'free'] as const;
export type NoteTargetType = (typeof NOTE_TARGET_TYPES)[number];

/** AI 分析范围 */
export const AI_SCOPES = ['session', 'module', 'global'] as const;
export type AiScope = (typeof AI_SCOPES)[number];

/** 专题练习状态 */
export const DRILL_STATUSES = ['pending', 'in_progress', 'completed'] as const;
export type DrillStatus = (typeof DRILL_STATUSES)[number];

/** 专题练习生成方式 */
export const DRILL_GENERATORS = ['ai', 'rule'] as const;
export type DrillGenerator = (typeof DRILL_GENERATORS)[number];

/** 薄弱模块优先级 */
export const WEAK_PRIORITIES = ['high', 'medium', 'low'] as const;
export type WeakPriority = (typeof WEAK_PRIORITIES)[number];

/** 导入查重策略 */
export const IMPORT_STRATEGIES = ['skip', 'overwrite', 'keep'] as const;
export type ImportStrategy = (typeof IMPORT_STRATEGIES)[number];

/** AI 服务商 */
export const AI_PROVIDERS = ['openai_compatible', 'deepseek', 'ollama'] as const;
export type AiProvider = (typeof AI_PROVIDERS)[number];

/* ============================== 枚举中文映射（UI 用） ============================== */

export const QUESTION_TYPE_LABELS: Readonly<Record<QuestionType, string>> = {
  single_choice: '单选题',
  multiple_choice: '多选题',
  true_false: '判断题',
  fill_blank: '填空题',
  subjective: '主观题',
  essay: '申论题'
};

export const EXAM_MODULE_LABELS: Readonly<Record<ExamModule, string>> = {
  verbal: '言语理解',
  quantitative: '数量关系',
  judgment: '判断推理',
  data_analysis: '资料分析',
  common_knowledge: '常识判断',
  political_theory: '政治理论',
  shenlun_summary: '申论·归纳概括',
  shenlun_analysis: '申论·综合分析',
  shenlun_countermeasure: '申论·提出对策',
  shenlun_essay: '申论·文章写作',
  shenlun_practical_writing: '申论·应用文写作'
};

/**
 * 模块引导卡说明（做题页在每个模块首题前展示，对标粉笔真题卷的「模块说明」卡）。
 * 行测五模块 + 政治理论采用国考卷面上的作答说明；申论模块不展示。
 */
export const EXAM_MODULE_DESCRIPTIONS: Readonly<Partial<Record<ExamModule, string>>> = {
  political_theory: '根据题目要求，在四个选项中选出一个最恰当的答案。',
  common_knowledge: '根据题目要求，在四个选项中选出一个最恰当的答案。',
  verbal: '本部分包括表达与理解两方面的内容。请根据题目要求，在四个选项中选出一个最恰当的答案。',
  quantitative: '在这部分试题中，每道题呈现一段表述数字关系的文字，要求你迅速、准确地计算出答案。',
  judgment: '本部分包括图形推理、定义判断、类比推理与逻辑判断四种类型的试题，在四个选项中选出一个最恰当的答案。',
  data_analysis: '所给出的图、表、文字或综合性资料均有若干个问题要你回答。你应根据资料提供的信息进行分析、比较、计算和判断处理。'
};

export const COGNITIVE_LEVEL_LABELS: Readonly<Record<CognitiveLevel, string>> = {
  remember: '识记',
  understand: '理解',
  apply: '应用',
  analyze: '分析'
};

export const SESSION_MODE_LABELS: Readonly<Record<SessionMode, string>> = {
  sequential: '顺序练习',
  random: '随机练习',
  paper: '试卷练习',
  special_drill: '专题练习'
};

export const COMPOSE_MODE_LABELS: Readonly<Record<ComposeMode, string>> = {
  module_balance: '模块均衡组卷',
  difficulty_gradient: '难度梯度组卷',
  weakness: '弱项强化组卷',
  wrong_variation: '错题变式组卷',
  real_paper: '真题卷组卷',
  sub_module: '考点专项组卷',
  topic: '专题随机组卷'
};

export const AI_PROVIDER_LABELS: Readonly<Record<AiProvider, string>> = {
  openai_compatible: 'OpenAI 兼容接口',
  deepseek: 'DeepSeek',
  ollama: 'Ollama（本地模型）'
};

/* ============================== 领域实体 DTO ============================== */

/** 选择题选项：键为选项字母（A/B/C/D...），值为选项内容 */
export type QuestionOptions = Readonly<Record<string, string>>;

/** 选择题正确答案：选项字母数组（单选恰好 1 个，多选至少 1 个） */
export type ChoiceAnswer = readonly string[];

/** 题目完整实体（主进程返回给渲染进程的形态） */
export interface Question {
  id: string;
  type: QuestionType;
  stem: string;
  options: QuestionOptions | null;
  correctAnswer: string | ChoiceAnswer;
  explanation: string;
  module: ExamModule;
  subModule: string;
  difficulty: number; // 1–5
  source: string;
  year: number | null;
  /** 粉笔题目唯一 id（回源校验/修复用；手工题为 null） */
  externalId?: string | null;
  /** 地区（国考 / 重庆 / 深圳…；未知为空串） */
  region?: string;
  /** 题干/选项/材料/解析任一含图片（图片题与题型是两个正交维度） */
  hasImages: boolean;
  /** 该题所有字段中的图片引用数量 */
  imageCount: number;
  cognitiveLevel: CognitiveLevel | null;
  material: string | null; // 资料分析/申论题组的共享材料
  groupId: string | null; // 题组 id（同一材料多题）
  fingerprint: string;
  tags: string[]; // 标签名列表（join 结果，非原始表结构）
  createdAt: number;
  updatedAt: number;
}

/** 题库列表条目（轻量，用于列表/虚拟滚动） */
export interface QuestionSummary {
  id: string;
  type: QuestionType;
  stem: string;
  module: ExamModule;
  subModule: string;
  difficulty: number;
  source: string;
  year: number | null;
  hasImages: boolean;
  imageCount: number;
  hasNote: boolean;
  favorite: boolean;
  wrong: boolean; // 最近一次作答是否错误（无记录时为 false）
  createdAt: number;
}

/** 题目历史答题记录（题目详情内展示） */
export interface AnswerRecordView {
  id: string;
  sessionId: string;
  questionId: string;
  userAnswer: string | ChoiceAnswer | null;
  isCorrect: boolean | null;
  timeSpentSeconds: number;
  errorReasonTag: ErrorReasonTag | string | null;
  markedUncertain: boolean;
  markedFavorite: boolean;
  redoCount: number;
  answeredAt: number;
  /** 判分定稿时间；null = 未判分（真题卷未交卷 / 主观题 / 仅浏览） */
  gradedAt?: number | null;
}

export interface Tag {
  id: string;
  name: string;
  category: string;
}

/** 题目历史作答统计（解析面板信息条使用；单机版替代粉笔全站统计） */
export interface QuestionHistory {
  attempts: number;
  correct: number;
  /** 历史错选中被选次数最多的选项（易错项，单机版用个人数据替代全站易错项） */
  topWrong: string | null;
  topWrongCount: number;
}

/* ============================== 导入 DTO ============================== */

/** 导入向导统一题目 DTO（JSON 导入的原生格式 / CSV 映射后的结果） */
export interface QuestionImportDto {
  type: QuestionType;
  stem: string;
  options?: Record<string, string> | undefined;
  correctAnswer: string | string[];
  explanation?: string | undefined;
  module: ExamModule;
  subModule?: string | undefined;
  difficulty?: number | undefined;
  source?: string | undefined;
  year?: number | null | undefined;
  cognitiveLevel?: CognitiveLevel | undefined;
  material?: string | undefined;
  groupId?: string | undefined;
  tags?: string[] | undefined;
  /** 粉笔题目 id（内容包内部用于建立试卷—题目关联，不进入 UI） */
  externalId?: string | undefined;
  /** 地区（国考 / 重庆 / 深圳…）；不填时由试卷归属回填 */
  region?: string | undefined;
  /** 题目主要归属的清洗后试卷名（内容包内部审计用） */
  paperKey?: string | undefined;
  /** 内容包内部：题干相同时用于区分不同题目（Fenbi id），不进入 UI */
  fingerprintKey?: string | undefined;
  /**
   * 稳定去重身份（题库内 questions.fingerprint）。
   * 导出时写入、导入时原样作为指纹使用：keep 副本没有 externalId，
   * 没有它就无法在重新导入时命中同一条记录。
   */
  dedupeKey?: string | undefined;
  /** 由导入器按实际内容重新计算；内容包里可携带，但不会直接信任 */
  hasImages?: boolean | undefined;
  imageCount?: number | undefined;
}

export interface ImportRowError {
  index: number;
  reason: string;
}

export interface ImportSummary {
  imported: number;
  skipped: number;
  overwritten: number;
  kept: number; // 作为新题保留（同指纹策略为 keep 时改写题干后缀）
  failed: ImportRowError[];
}

export interface ImportErrorItem {
  index: number;
  reason: string;
}

export interface ImportParseResult {
  format: 'json' | 'csv';
  /** 预览条目（最多 50 条；完整数据保留在主进程暂存区，凭 stagingToken 在 import:execute 取用） */
  rows: QuestionImportDto[];
  /** 可导入总条数（含预览之外的） */
  totalCount: number;
  /** 主进程暂存区令牌（import:execute / import:remapCsv 凭此取用） */
  stagingToken: string;
  csvColumns: string[]; // CSV 原始列名（JSON 导入时为空数组）
  suggestedMapping: Record<string, string> | null; // CSV 列名 -> 标准字段名
  parseErrors: ImportErrorItem[];
}

export type ImportPhase = 'parsing' | 'deduping' | 'writing' | 'done';

/** 主进程 → 渲染进程的导入进度事件（通道 import:progress） */
export interface ImportProgress {
  phase: ImportPhase;
  processed: number;
  total: number;
  batch: number;
  totalBatches: number;
}

export interface DedupeGroup {
  fingerprint: string;
  questionIds: string[];
  preview: string; // 题干前 80 字
}

/** 导入批次视图（导入历史/审计列表行） */
export interface ImportBatchView {
  id: string;
  sourceFile: string;
  strategy: string;
  format: string;
  totalRows: number;
  imported: number;
  skipped: number;
  overwritten: number;
  kept: number;
  failedCount: number;
  startedAt: number;
  finishedAt: number | null;
  /** 当前仍存在于题库中的该批题目数（删除后减少） */
  questionCount: number;
}

/* ============================== 练习会话 DTO ============================== */

/** 组卷参数快照（存入 practice_sessions.paper_config） */
export interface PaperConfigSnapshot {
  mode: ComposeMode;
  seed: number | null;
  config: Record<string, unknown>;
  /** 集合开练来源：错题/收藏/笔记；用于错题训练答对后的移出确认。 */
  collectionKind?: KnowledgeKind | undefined;
}

export interface PracticeSession {
  id: string;
  mode: SessionMode;
  title: string;
  paperConfig: PaperConfigSnapshot | null;
  startedAt: number;
  finishedAt: number | null;
  totalQuestions: number;
  answeredCount: number;
  correctCount: number;
  totalTimeSeconds: number;
  durationSeconds: number | null; // 倒计时总时长（null = 正计时）
  /** 背题模式：只浏览题目与答案，不判分、不写作答记录（对标粉笔「做题 / 背题」出题模式） */
  studyMode: boolean;
  /** 判分模式：真题卷 deferred = 交卷后统一判分；其余 immediate */
  gradingMode?: 'immediate' | 'deferred';
  /** 已累计的暂停时长（毫秒）；服务端持久化，离开做题页再回来不会丢 */
  pausedTotalMs?: number;
  /** 当前暂停开始时间；null = 未暂停。服务端持久化，用于恢复暂停界面 */
  pausedAt?: number | null;
}

export interface PracticeSessionSummary {
  id: string;
  mode: SessionMode;
  title: string;
  startedAt: number;
  finishedAt: number | null;
  totalQuestions: number;
  /** 已作答（含主观题非空文本） */
  answeredCount: number;
  correctCount: number;
  /** 有客观判分的作答数：得分/正确率的分母；纯申论场次为 0，界面显示「—」 */
  judgedCount: number;
  totalTimeSeconds: number;
  studyMode: boolean;
}

/** 逐题保存作答的请求（增量写入，防崩溃丢失） */
export interface SaveAnswerReq {
  sessionId: string;
  questionId: string;
  /** 已确认提交的标准答案；未确认的草稿只允许存在渲染层，不落库、不判分 */
  userAnswer: string | readonly string[] | null;
  timeSpentSeconds: number;
  markedUncertain: boolean;
  markedFavorite: boolean;
  /** undefined=不修改；null=清除错因标记 */
  errorReasonTag?: string | null | undefined;
  /** 收藏/存疑状态是否由用户显式切换；普通浏览或切题不携带，避免覆盖全局状态 */
  favoriteChanged?: boolean | undefined;
  uncertainChanged?: boolean | undefined;
  /** 真题卷：先只保存原始答案，交卷时再统一判分（缺省 false） */
  deferGrading?: boolean | undefined;
  /**
   * 明确清空本题答案（区别于“未传答案”）。
   * 延期判分多选题取消全部选项后，userAnswer 会变成 []；主进程必须据此把旧答案清掉，
   * 不能把 [] 当成“仅浏览”而保留数据库里的旧答案。
   */
  clearAnswer?: boolean | undefined;
}

export interface SaveAnswerRes {
  isCorrect: boolean | null;
  correctAnswer: string | ChoiceAnswer;
  redoCount: number;
}

export interface SessionFinishRes {
  sessionId: string;
  totalQuestions: number;
  answeredCount: number;
  correctCount: number;
  /** 有客观判分的作答数（得分分母；纯主观场次为 0） */
  judgedCount: number;
  totalTimeSeconds: number;
}

/* ============================== 组卷 DTO ============================== */

/** 组卷题源：auto=专题题库有题用专题，否则用历年试卷；topic=只用专题；paper=只用历年试卷 */
export type ComposePoolScope = 'auto' | 'topic' | 'paper';

export interface ModuleBalanceConfig {
  mode: 'module_balance';
  /** 模块 -> 题量 */
  moduleCounts: Record<string, number>;
  /** 题源；缺省 auto（专题有题用专题，否则历年试卷） */
  poolScope?: ComposePoolScope | undefined;
  /** 出题年份下限（含）：只抽 year >= yearFrom 的题；缺省不限（对标粉笔「不限/近3年/近5年/近10年」） */
  yearFrom?: number | undefined;
  excludeRecentDays?: number | undefined;
  /** 智能组卷：尽量避开所有做过的题（不是绝对；不足时由调用方决定放宽） */
  avoidDone?: boolean | undefined;
  /** 智能组卷：题量必须精确满足，不足时报错而不是静默少题 */
  strictCount?: boolean | undefined;
  /** 智能组卷：模块内子模块目标题量（如言语：选词填空/片段阅读/语句表达）。 */
  subModuleCounts?: Record<string, Record<string, number>> | undefined;
  seed?: number | undefined;
}

export interface DifficultyRatio {
  easy: number;
  medium: number;
  hard: number;
}

export interface DifficultyGradientConfig {
  mode: 'difficulty_gradient';
  totalQuestions: number;
  ratio: DifficultyRatio;
  modules?: ExamModule[] | undefined; // 缺省为全部行测模块
  /** 题源；缺省 auto（专题有题用专题，否则历年试卷） */
  poolScope?: ComposePoolScope | undefined;
  yearFrom?: number | undefined;
  excludeRecentDays?: number | undefined;
  seed?: number | undefined;
}

/** 弱项强化的输入：来自分析模块的模块摘要 */
export interface ModuleWeaknessInput {
  module: ExamModule;
  accuracy: number; // 0–1
  avgTimeSeconds: number;
  /** 样本量（作答数）。低于 WEAK_MIN_SAMPLE 时组卷引擎对该模块降权（正确率噪声大）；缺省视为样本充足 */
  answered?: number;
}

export interface WeaknessConfig {
  mode: 'weakness';
  totalQuestions: number;
  weaknesses: ModuleWeaknessInput[];
  /** 题源；缺省 auto（专题有题用专题，否则历年试卷） */
  poolScope?: ComposePoolScope | undefined;
  yearFrom?: number | undefined;
  excludeRecentDays?: number | undefined;
  seed?: number | undefined;
}

export interface WrongVariationConfig {
  mode: 'wrong_variation';
  totalQuestions: number;
  /** 错题（is_correct = 0 且未掌握）的 question id 列表 */
  wrongQuestionIds: string[];
  /** 题源；缺省 auto（专题有题用专题，否则历年试卷） */
  poolScope?: ComposePoolScope | undefined;
  /** 混合模式（错题重做）：把原错题本身也混入练习（前置重做，变式题填充剩余名额） */
  includeOriginal?: boolean | undefined;
  yearFrom?: number | undefined;
  excludeRecentDays?: number | undefined;
  seed?: number | undefined;
}

export interface RealPaperConfig {
  mode: 'real_paper';
  source: string; // 年份+地区+试卷名
  /** 按题型抽取配置（与 byModule 二选一；都缺省为整卷抽取） */
  byType?: Partial<Record<QuestionType, number>> | undefined;
  /** 按模块抽取配置（真题卷按模块配置抽取；与 byType 二选一） */
  byModule?: Array<{ module: ExamModule; count: number }> | undefined;
  /**
   * 整卷抽取时的题目顺序：
   * - shuffle（默认）：种子洗牌（防背题）
   * - module：按卷面模块顺序分节（政治理论 → 常识判断 → 言语 → 数量 → 判断 → 资料），节内保持种子洗牌
   */
  order?: 'shuffle' | 'module' | undefined;
  yearFrom?: number | undefined;
  excludeRecentDays?: number | undefined;
  seed?: number | undefined;
}

/**
 * 单考点专项组卷（对标粉笔「考点练习 / 考点闯关」）：
 * 从「模块 + 知识点」这一最小考点内抽题，是考点目录页点卡片后的直达入口。
 */
/**
 * 专题/考点抽题的公共筛选条件。
 * 所有条件都在数据库题池上生效，题量、已做量等统计仍按全库真实数据计算。
 */
export interface QuestionFilterConfig {
  yearFrom?: number | undefined;
  yearTo?: number | undefined;
  difficultyMin?: number | undefined;
  difficultyMax?: number | undefined;
  /** 地区白名单（国考 / 重庆 / 深圳…）；缺省不限 */
  regions?: string[] | undefined;
  /** true=只抽图片题；false/undefined=不限 */
  imageOnly?: boolean | undefined;
  excludeRecentDays?: number | undefined;
  seed?: number | undefined;
}

export interface SubModuleDrillConfig extends QuestionFilterConfig {
  mode: 'sub_module';
  module: ExamModule;
  subModule: string;
  totalQuestions: number;
  /** 出题范围：all=全部 / undone=仅未做 / wrong=仅错题（按每题最近一次作答判断） */
  scope?: 'all' | 'undone' | 'wrong' | undefined;
}

/** 专题多考点：按考点分配题量，在每个考点内种子随机抽取 */
export interface TopicTarget {
  module: ExamModule;
  subModule: string;
  count: number;
}

export interface TopicDrillConfig extends QuestionFilterConfig {
  mode: 'topic';
  targets: TopicTarget[];
  scope?: 'all' | 'undone' | 'wrong' | undefined;
}

export type ComposeConfig =
  | ModuleBalanceConfig
  | DifficultyGradientConfig
  | WeaknessConfig
  | WrongVariationConfig
  | RealPaperConfig
  | SubModuleDrillConfig
  | TopicDrillConfig;

export interface ComposeResult {
  questionIds: string[];
  meta: {
    moduleDistribution: Record<string, number>;
    difficultyDistribution: Record<string, number>;
    totalTimeEstimateSeconds: number;
    warnings: string[];
  };
}

/* ============================== 分析 DTO（提示词 6） ============================== */

export interface ModuleTrendPoint {
  date: string; // YYYY-MM-DD
  accuracy: number; // 0–1
}

export interface ModuleSummary {
  module: ExamModule;
  accuracy: number; // 0–1；无数据时为 0
  answered: number;
  correct: number;
  avgTime: number; // 秒
  timeStd: number; // 用时标准差（秒）
  trend: ModuleTrendPoint[];
  priority: WeakPriority;
}

/** 错因分布统计视角：wrong=真实错题 / lucky=蒙对标记 / all=两者合并 */
export type ErrorDistScope = 'all' | 'wrong' | 'lucky';

export interface ErrorDistributionItem {
  tag: string;
  count: number;
}

export interface SubModuleHeatCell {
  subModule: string;
  accuracy: number;
  answered: number;
}

export interface SubModuleHeatRow {
  module: ExamModule;
  cells: SubModuleHeatCell[];
}

/** F19-9：标签热力（按题目标签聚合作答数 / 正确率） */
export interface TagHeatRow {
  tag: string;
  answered: number;
  correct: number;
  accuracy: number;
}

/** 考点掌握状态（对标粉笔考点闯关的四种状态色） */
export type SubModuleStatus = 'unpracticed' | 'weak' | 'watch' | 'good';

/**
 * 考点目录行：题库题量 + 个人练习进度。
 * answered/correct 按「每题最近一次作答」统计（与错题池、薄弱诊断口径一致），
 * 因此同一题重复刷不会把进度刷超过 100%。
 */
export interface SubModuleCatalogRow {
  module: ExamModule;
  subModule: string;
  total: number;
  /** 已练题数（有任何作答记录即算，含申论主观作答） */
  answered: number;
  /** 其中有客观判分的题数（选择题/判断题/填空题；申论为 0） */
  judged: number;
  correct: number;
  accuracy: number; // 0–1；按 judged 计算，未判分时为 0
  lastAnsweredAt: number | null;
  status: SubModuleStatus;
}

/** 题目集合口径（对标粉笔「我的错题 / 我的收藏 / 我的笔记」三种知识树） */
export const KNOWLEDGE_KINDS = ['wrong', 'favorite', 'note'] as const;
export type KnowledgeKind = (typeof KNOWLEDGE_KINDS)[number];

export const KNOWLEDGE_KIND_LABELS: Readonly<Record<KnowledgeKind, string>> = {
  wrong: '错题',
  favorite: '收藏',
  note: '笔记'
};

/**
 * 集合开练的题目排序方式（对标粉笔错题本「题目排序方式」）：
 * - module：按行测模块顺序（默认，便于按模块集中复习）
 * - recent_wrong：最近答错的排前面（仅错题集合有意义）
 * - wrong_count：错误次数多的排前面（仅错题集合有意义）
 * - random：随机顺序
 */
export const SCOPE_ORDERS = ['module', 'recent_wrong', 'wrong_count', 'random'] as const;
export type ScopeOrder = (typeof SCOPE_ORDERS)[number];

export const SCOPE_ORDER_LABELS: Readonly<Record<ScopeOrder, string>> = {
  module: '按模块',
  recent_wrong: '最近答错',
  wrong_count: '错误次数',
  random: '随机顺序'
};

/** 错题 / 收藏 / 笔记按知识点聚合的数量行（只含有题的考点） */
export interface KnowledgeCountRow {
  module: ExamModule;
  subModule: string;
  count: number;
}

/** 个人历史得分分布（单机版替代粉笔全站得分分布图） */
export interface ScoreBucket {
  /** 区间下界（0/10/20…90），区间为 [from, from+10) */
  from: number;
  count: number;
}

export interface ScoreDistribution {
  buckets: ScoreBucket[];
  total: number;
  average: number | null;
  best: number | null;
  /** 本次成绩（传入 sessionId 且该会话已结束且有作答时给出） */
  current: number | null;
}

/** 单场成绩的模块拆分（分值与题量都按本场实际卷面计算） */
export interface SessionScoreModule {
  module: ExamModule;
  total: number;
  answered: number;
  correct: number;
  maxScore: number;
  earnedScore: number;
}

export type SessionScoreMethod =
  | 'paper_chapters'
  | 'declared_points'
  | 'shenlun_fixed'
  | 'module_weights'
  | 'mixed';

/**
 * 成绩计算明细：
 * - paper_chapters：按试卷 chapters.presetScore ÷ 章节题量逐题分摊（行测 39 套真题）；
 * - declared_points：按题干「（10分）」等声明分值（申论；可为 100/150 分制）；
 * - module_weights：无固定卷面的练习，按模块权重对本次实际题量归一化。
 */
export interface SessionScoreResult {
  sessionId: string;
  method: SessionScoreMethod;
  /** 百分制成绩（仅以客观题满分为分母；主观题不计入），无客观判分题 / 无已判分作答 / 存在未判分作答（延期判分未交卷）时为 null */
  percent: number | null;
  /** 归一化到 100 分制后的卷面得分 / 满分（无题时为 0） */
  rawEarned: number;
  rawMax: number;
  /** P2-4：未归一化的原始分值合计（练习为模块权重和；用于提示原始规模） */
  rawTotal: number;
  /** 客观题满分（百分制分母） */
  objectiveMax: number;
  totalQuestions: number;
  answeredQuestions: number;
  gradedQuestions: number;
  subjectiveQuestions: number;
  modules: SessionScoreModule[];
  explanation: string;
}

export interface RadarDimension {
  label: string;
  value: number; // 0–100
}

export interface OverviewStats {
  totalQuestions: number;
  /** 专题题库题量：不包含任何历年试卷里的题目（试卷题只在「历年试卷」练习） */
  topicQuestionCount: number;
  totalSessions: number;
  totalAnswers: number;
  overallAccuracy: number; // 0–1，无数据为 0
  recent7DaysAnswers: number;
  favoriteCount: number;
  /** 连续学习天数（含今天；今天还没学但昨天学过时按截至昨天计，不打断连击） */
  streakDays: number;
  /** 今日（本地时区自然日）作答数 */
  todayAnswers: number;
  /** 今日完成的练习场次 */
  todaySessions: number;
  /** 预测分（对标粉笔首页「预测分 X/100」）：累计已答正确率 × 100，无作答为 0 */
  scoreEstimate: number;
  /** 错题数：最近一次作答仍错误的题目数（与错题池同口径） */
  wrongCount: number;
  /** 笔记总数 */
  noteCount: number;
}

/** 真题卷卷面章节（来自粉笔 sheet 接口，顺序即卷面顺序） */
export interface PaperChapter {
  name: string;
  questionCount: number;
  timeSeconds?: number | undefined;
  presetScore?: number | undefined;
  desc?: string | undefined;
}

/** 真题卷摘要 —— 对标粉笔「历年试卷」列表行 */
export interface PaperSourceSummary {
  /** 稳定试卷 id；不在 papers 表、按 source 聚合的合成条目为 `source:<source>` */
  id: string;
  /** 清洗后的展示名：年份 + 地区 + 卷别，例如「2026 国考 行政执法卷」 */
  source: string;
  year: number | null;
  region: string;
  examType: string;
  variant: string;
  /** 试卷难度（粉笔卷面难度，1–5，保留一位小数） */
  difficulty: number;
  questionCount: number;
  /** 有图片的题目数 */
  imageQuestionCount: number;
  /** 卷面章节结构 */
  chapters: PaperChapter[];
  /** 项目内原卷 PDF 相对路径（内容包内），没有时为 null */
  pdfFile: string | null;
  /**
   * 原卷 PDF 是否真实可用（详情接口按磁盘/内容包实际检查后返回）。
   * 源题库当前不保留 PDF，因此列表/详情不显示「原卷 PDF」入口。
   */
  pdfAvailable?: boolean | undefined;
  /** 题库内平均难度（由题目 difficulty 计算，用于旧库兼容） */
  avgDifficulty: number;
  moduleCounts: Partial<Record<ExamModule, number>>;
  /** 做过几次（含未交卷） */
  attempts: number;
  /** 已交卷完成次数（与 attempts 分开，界面显示「完成次数」） */
  finishedAttempts: number;
  bestScore: number | null; // 已交卷场次里的最高得分（正确率 × 100）
  /** 最近一次练习会话：未交卷 => 继续做题；已交卷 => 查看报告；从未做过 => null */
  lastSessionId: string | null;
  lastFinished: boolean;
}

/* ============================== AI DTO（提示词 7） ============================== */

export interface AiConfigView {
  provider: AiProvider;
  baseUrl: string;
  model: string;
  hasKey: boolean; // 永远不返回明文密钥
}

/** 保存 AI 配置请求（apiKey 为空字符串表示不修改已保存的密钥） */
export interface SaveAiConfigReq {
  provider: AiProvider;
  baseUrl: string;
  model: string;
  apiKey: string;
  /** 显式清除已保存密钥；留空 apiKey 仍表示「不修改」 */
  clearApiKey?: boolean | undefined;
}

export interface AiDiagnoseRes {
  ok: boolean;
  reportMarkdown: string;
  modelUsed: string;
  error: string | null; // 降级原因（ok=false 时有值）
}

export interface AiExplainRes {
  ok: boolean;
  markdown: string;
  modelUsed: string;
  error: string | null;
}

export interface AiOptimizeDrillRes {
  ok: boolean;
  selectedIds: string[];
  rationale: string;
  error: string | null;
}

export interface AiAnalysisRecordView {
  id: string;
  scope: AiScope;
  outputMarkdown: string;
  modelUsed: string;
  createdAt: number;
}

/* ============================== 笔记 DTO（提示词 8） ============================== */

export interface Note {
  id: string;
  targetType: NoteTargetType;
  targetId: string | null;
  title: string;
  contentMarkdown: string;
  contentJson: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface NoteSummary {
  id: string;
  targetType: NoteTargetType;
  targetId: string | null;
  title: string;
  excerpt: string;
  updatedAt: number;
}

/* ============================== 申论 DTO（提示词 8） ============================== */

export interface EssayDraftMeta {
  id: string;
  questionId: string;
  contentLength: number;
  selfAssessmentScore: number | null;
  hasAiFeedback: boolean;
  createdAt: number;
}

export interface EssayDraft {
  id: string;
  questionId: string;
  draftContent: string;
  aiFeedback: string | null;
  selfAssessmentScore: number | null;
  createdAt: number;
}

export interface MaterialHighlightRange {
  paragraphIndex: number;
  start: number;
  end: number;
}

/* ============================== 专题练习 DTO（提示词 7） ============================== */

export interface SpecialDrill {
  id: string;
  title: string;
  targetModule: ExamModule | null;
  targetTags: string[];
  questionIds: string[];
  generatedBy: DrillGenerator;
  status: DrillStatus;
  createdAt: number;
  /** 已作答题数（drill:list 返回时计算；对齐粉笔专题卡"已做 x/y"进度副标题） */
  answeredCount?: number;
}

/* ============================== 学习目标（粉笔「我的 vs 目标」体系） ============================== */

/**
 * 学习目标（全库单行）：目标总分 + 各模块目标正确率 + 考试日期。
 * 默认值参考粉笔用户报告页：政治/常识/数量 65%、判断 75%、言语 82%、资料 88%。
 */
export interface StudyGoal {
  targetScore: number;
  /** 各模块目标正确率（0~1）；未设置的模块用 defaultModuleTargets 兜底 */
  moduleTargets: Partial<Record<ExamModule, number>>;
  /** 考试日期（毫秒时间戳）；null=未设置 */
  examDate: number | null;
  updatedAt: number;
}

/** 保存学习目标请求（targetScore/examDate 可空表示不修改） */
export interface SaveStudyGoalReq {
  targetScore: number;
  moduleTargets: Partial<Record<ExamModule, number>>;
  examDate: number | null;
}

/** 粉笔默认目标正确率（其报告页知识树观察值；用户可改） */
export const DEFAULT_MODULE_TARGETS: Readonly<Partial<Record<ExamModule, number>>> = {
  political_theory: 0.65,
  common_knowledge: 0.65,
  verbal: 0.82,
  quantitative: 0.65,
  judgment: 0.75,
  data_analysis: 0.88
};

/** 模块目标达成分析行（我的 vs 目标） */
export interface ModuleGoalGap {
  module: ExamModule;
  /** 目标正确率（0~1）；来自 study_goals，未配置时用 DEFAULT_MODULE_TARGETS */
  targetAccuracy: number;
  /** 我的正确率（0~1，有判分的作答）；无数据为 0 */
  myAccuracy: number;
  /** 差距 = targetAccuracy - myAccuracy（正值表示未达标） */
  gap: number;
  /** 已判分作答数 / 题库总题数 */
  answered: number;
  totalInBank: number;
}

/* ============================== 统计快照（预测分趋势） ============================== */

/** 交卷统计快照（stats_snapshots 表的行投影） */
export interface StatsSnapshot {
  id: string;
  kind: string;
  scoreEstimate: number;
  totalAnswers: number;
  totalCorrect: number;
  sessionId: string | null;
  sessionScore: number | null;
  capturedAt: number;
}

/** 预测分趋势点（前端折线图） */
export interface ScoreTrendPoint {
  capturedAt: number;
  scoreEstimate: number;
  totalAnswers: number;
  sessionScore: number | null;
}

/* ============================== 通用 ============================== */

export interface PageReq {
  page: number;
  pageSize: number;
}

export interface PageRes<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

export interface AppInfo {
  version: string;
  dbPath: string;
  ftsAvailable: boolean;
  platform: string;
  userDataPath: string;
  /** 个人数据 JSON 目录（桌面/gongkao-xiaojiu；不可写时回退文档/用户目录） */
  personalDataPath: string;
}

export interface OkRes {
  ok: true;
}

/* ============================== 题库内容包 / 恢复 ============================== */

/**
 * 题库内容包（离线随安装包分发，或存放在用户 GitHub 私有仓库）：
 * - manifest.json + 一个或多个分片 JSON（内容为 QuestionImportDto[]）
 * - 每个分片记录 sha256 与题量，导入前必须全部校验通过（校验失败绝不写库）
 * - packId + version 用于幂等：同一版本只导入一次，重复启动不会重复写库
 */
export interface ContentPackShard {
  file: string;
  count: number;
  sha256: string;
}

/** 内容包内的一套试卷：题目通过 questionIds 与分片中的 externalId 关联（允许跨卷复用同一题） */
export interface ContentPackPaper {
  id: string;
  source: string;
  year: number;
  region: string;
  examType: string;
  variant: string;
  difficulty: number;
  questionCount: number;
  chapters: PaperChapter[];
  pdfFile?: string | null | undefined;
  questionIds: string[];
  /** 粉笔筛选分类（国考 / 省考模拟题 / 安徽 …）；本地 JSON 目录直接给出 */
  category?: string | undefined;
  /** 省考模拟题的第二级分类（通用卷 / 江苏 …） */
  subCategory?: string | undefined;
  categories?: string[] | undefined;
  subCategories?: string[] | undefined;
  recommended?: boolean | undefined;
}

export interface ContentPackManifest {
  format: 'gongkao-content-pack';
  formatVersion: 1;
  packId: string;
  name: string;
  version: string;
  createdAt: string;
  questionCount: number;
  shards: ContentPackShard[];
  /** 试卷目录（可选；新内容包会携带，旧包没有时回退按 source 聚合） */
  papers?: ContentPackPaper[] | undefined;
  /**
   * 种子包：只在题库为空时自动导入（避免把示例题/测试题灌进已有真实题库）。
   * 用户自己生成的正式内容包不要设置此项。
   */
  seedOnly?: boolean;
}

export type ContentPackSource = 'bundled' | 'repo' | 'directory';

export interface ContentPackView {
  packId: string;
  name: string;
  version: string;
  questionCount: number;
  source: ContentPackSource;
}

/** 已导入的内容包状态（存 app_kv：content.pack.{packId}） */
export interface ContentPackState {
  packId: string;
  version: string;
  importedAt: number;
  questionCount: number;
}

/* ============================== 地区源题库（项目内源 JSON） ============================== */

export type SourcePaperStatus = 'imported' | 'partial' | 'available' | 'missing';

/** 源题库中的一套卷（来自项目内 历年试卷/题库/行测/catalog.json，不等于已入库） */
export interface SourceLibraryPaper {
  paperId: number;
  /** 稳定试卷 id，与 papers.id 一致（fenbi-xingce-<paperId>） */
  id: string;
  source: string;
  rawName: string;
  year: number;
  group: string;
  region: string;
  variant: string;
  difficulty: number;
  /** 卷面题量（题位，含跨卷复用） */
  questionCount: number;
  chapters: PaperChapter[];
  folder: string;
  /** 源 JSON 文件名；源题库当前不保留 PDF 时为空字符串（不再是悬空 .pdf 路径） */
  pdfFile: string;
  jsonAvailable: boolean;
  pdfAvailable: boolean;
  imported: boolean;
  /** 已关联到数据库的题位数（imported/partial 时有值） */
  linkedCount: number;
  status: SourcePaperStatus;
  /** 粉笔筛选分类（国考 / 国考模拟题 / 省考模拟题 / 安徽 … / 选调） */
  category?: string | undefined;
  /** 省考模拟题的第二级分类（通用卷 / 江苏 …） */
  subCategory?: string | undefined;
  /** 同一套卷可能同时出现在多个分类（推荐/国考、省考模拟题/安徽） */
  categories?: string[] | undefined;
  subCategories?: string[] | undefined;
  /** 是否属于粉笔「推荐」列表 */
  recommended?: boolean | undefined;
}

export interface SourceLibraryGroup {
  group: string;
  total: number;
  imported: number;
}

export interface SourceLibraryOverview {
  /** 当前生效的源题库根目录（绝对路径）；未配置/找不到时为 null */
  root: string | null;
  available: boolean;
  /** 源数据总套数 / 已入库套数 / 可选未入库套数 */
  totalPapers: number;
  importedPapers: number;
  optionalPapers: number;
  /** 题位总数与去重题数（真实统计，不预估） */
  totalQuestionSlots: number;
  uniqueQuestions: number;
  groups: SourceLibraryGroup[];
  regions: string[];
  papers: SourceLibraryPaper[];
  /** 源索引建立的题目数（0 表示尚未建立） */
  indexedQuestions: number;
  indexBuiltAt: number | null;
}

/** 轻量统计：对话框只显示题源数量，不传输 7,474 套试卷明细 */
export interface SourceLibraryStats {
  available: boolean;
  totalPapers: number;
  importedPapers: number;
  optionalPapers: number;
  totalQuestionSlots: number;
  uniqueQuestions: number;
}

export interface SourceImportFailure {
  kind: 'paper' | 'question';
  paperId: number;
  source: string;
  questionId?: string | undefined;
  reason: string;
}

/** 地区源卷导入的实时进度（主进程 -> 渲染进程 source:progress） */
export interface SourceImportProgress {
  /** P2-19：导入可取消；取消后以 'cancelled' 阶段收尾（不再假装 'done'） */
  stage: 'start' | 'import' | 'cancelled' | 'done' | 'error';
  /** 当前第几套 / 共几套（从 1 开始；done 时等于 total） */
  paperIndex: number;
  paperTotal: number;
  paperSource: string;
  /** 已处理题数（含跳过）/ 本次计划题数 */
  questionsProcessed: number;
  questionsTotal: number;
  questionsImported: number;
  questionsSkipped: number;
  /** 实测速度（题/秒）；样本不足时 undefined，不预估 */
  questionsPerSecond?: number | undefined;
  elapsedMs: number;
  message: string;
}

export interface SourceImportResult {
  importedPapers: number;
  importedQuestions: number;
  skippedPapers: number;
  failedPapers: number;
  failures: SourceImportFailure[];
  /** 非致命提示（如 P0-4 跳过空题干/空解析题） */
  warnings: string[];
  /** 全部成功时为空 */
  message: string;
  /** P2-19：用户通过 source:cancelImport 取消，已完成的套卷保留 */
  cancelled: boolean;
}

export interface QuestionRepairInfo {
  questionId: string;
  externalId: string | null;
  field: string;
  before: string;
  after: string;
  sourceFile: string | null;
  status: 'repaired' | 'unresolved';
  message: string | null;
  repairedAt: number;
}

export interface SourceAuditResult {
  checked: number;
  issues: number;
  repaired: number;
  unresolved: number;
  details: QuestionRepairInfo[];
  message: string;
}

export interface PaperDetailQuestion {
  questionId: string;
  questionNumber: number;
  sectionIndex: number;
  sectionName: string;
  type: QuestionType;
  stem: string;
  difficulty: number;
  hasImages: boolean;
  answered: boolean;
  lastCorrect: boolean | null;
}

export interface PaperDetail {
  paper: PaperSourceSummary;
  questions: PaperDetailQuestion[];
  integrity: {
    expected: number;
    linked: number;
    missing: number;
    repaired: number;
    message: string | null;
  };
}

/** 内容包导入进度（主 -> 渲染事件 content:progress） */
export const CONTENT_PROGRESS_STAGES = ['verify', 'download', 'import', 'cancelled', 'done', 'error'] as const;
export type ContentProgressStage = (typeof CONTENT_PROGRESS_STAGES)[number];

export interface ContentProgress {
  stage: ContentProgressStage;
  /** 0–100 */
  percent: number;
  /** 中文进度说明（直接展示给用户） */
  message: string;
  current?: number | undefined;
  total?: number | undefined;
  /** 实际导入速度（题/秒），无样本时为 undefined（不预估） */
  questionsPerSecond?: number | undefined;
  /** 本阶段已用毫秒数 */
  elapsedMs?: number | undefined;
}

export interface ContentImportResult {
  packId: string;
  version: string;
  imported: number;
  skipped: number;
  total: number;
  /** 用户中途取消时为 true（已完成的批次保留） */
  cancelled: boolean;
  /** 逐题失败原因（重试后仍失败）；为空/缺省表示全部成功 */
  failures?: string[] | undefined;
}

/** 内容包导入的服务层选项（主进程内部使用） */
export interface ContentImportOptions {
  source: ContentPackSource;
  onProgress?: ((progress: ContentProgress) => void) | undefined;
  shouldCancel?: (() => boolean) | undefined;
}

/** GitHub 私有仓库配置（令牌单独加密存储，本视图只暴露 hasToken） */
export interface ContentRepoConfigView {
  repo: string;
  branch: string;
  path: string;
  hasToken: boolean;
}

export interface SaveContentRepoConfigReq {
  repo: string;
  branch: string;
  path: string;
  /** 留空表示保持旧令牌；传入非空字符串则覆盖 */
  token?: string | undefined;
}

/** 数据库健康状态 + 内容包/仓库概览（渲染层启动门禁用） */
export interface RecoveryStatus {
  healthy: boolean;
  error: string | null;
  dbPath: string;
  /** 内置内容包（安装包 resources/content-packs 下最大的那个） */
  bundledPack: ContentPackView | null;
  /** 全部内置内容包（用于后台导入完成后判断是否全部落库） */
  bundledPacks?: ContentPackView[] | undefined;
  /** 已落库的全部内置内容包状态（与 bundledPacks 对应） */
  importedPacks?: ContentPackState[] | undefined;
  /** 是否仍有内置内容包在后台导入 */
  bundledImportRunning?: boolean | undefined;
  /** 是否有内置包缺失/半套，需要后台补齐 */
  bundledPacksNeedImport?: boolean | undefined;
  repoConfigured: boolean;
  lastPack: ContentPackState | null;
}

/** 个人数据冲突的原因：恢复备份 / 内容包隔离重建 / 启动时版本号不一致兜底。 */
export type UserDataConflictReason =
  | 'db-restore'
  | 'recovery-restore'
  | 'content-rebuild'
  | 'revision-mismatch';

/**
 * 恢复/重建后的「冲突待确认」状态（存 SQLite data_meta['userdata.conflict']）。
 * 存在期间禁止任何自动导出，必须由用户显式选择以 JSON 还是当前库为准。
 */
export interface UserDataConflictState {
  reason: UserDataConflictReason;
  at: number;
  detail?: string | undefined;
}

export interface UserDataConflictStatus {
  conflict: UserDataConflictState | null;
  manifestCounts: Record<string, number>;
  dbCounts: { sessions: number; answers: number; notes: number; flags: number };
  dbRev: number;
  manifestUpdatedAt: number | null;
  userDataRoot: string;
}
