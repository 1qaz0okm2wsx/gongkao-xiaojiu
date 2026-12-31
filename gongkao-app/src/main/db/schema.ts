/**
 * db/schema.ts — Drizzle ORM SQLite Schema（提示词 1）。
 *
 * 设计要点：
 * - 时间戳统一存毫秒整数（Date.now()），SQLite 无原生时间类型，整数便于区间查询与索引。
 * - 布尔字段用 integer({ mode: 'boolean' })；JSON 字段用 text({ mode: 'json' })。
 * - fingerprint 全局唯一，是查重的唯一键（SHA-256，见 services/fingerprint.ts）。
 * - answer_records 复合索引覆盖三类查询：
 *     1) 按模块统计正确率  -> (question_id, is_correct) + questions(module) 索引
 *     2) 按错因统计        -> (is_correct, error_reason_tag)
 *     3) 按时间段查询/趋势 -> (answered_at)
 * - (session_id, question_id) 唯一索引：同一会话同一题只有一条记录，支持增量 upsert。
 */
import { relations } from 'drizzle-orm';
import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex
} from 'drizzle-orm/sqlite-core';
import type {
  AiScope,
  CognitiveLevel,
  DrillGenerator,
  DrillStatus,
  ErrorReasonTag,
  ExamModule,
  NoteTargetType,
  PaperChapter,
  QuestionOptions,
  QuestionType,
  SessionMode
} from '@shared/types';

/* ============================== questions ============================== */

export const questions = sqliteTable(
  'questions',
  {
    id: text('id').primaryKey(),
    type: text('type').$type<QuestionType>().notNull(),
    stem: text('stem').notNull(),
    /** JSON：选择题选项 { A: '...', B: '...' }；非选择题为 null */
    options: text('options', { mode: 'json' }).$type<QuestionOptions>(),
    /** JSON 数组（选择题答案字母）或纯文本（判断/填空/主观） */
    correctAnswer: text('correct_answer', { mode: 'json' })
      .$type<string | string[]>()
      .notNull(),
    explanation: text('explanation').notNull().default(''),
    module: text('module').$type<ExamModule>().notNull(),
    subModule: text('sub_module').notNull().default(''),
    difficulty: integer('difficulty').notNull().default(3),
    source: text('source').notNull().default(''),
    year: integer('year'),
    /**
     * 粉笔题目唯一 id（回源校验/修复的稳定键）。
     * 手工录入题为 null；内容包与地区源导入会写入。唯一索引允许多个 null。
     */
    externalId: text('external_id'),
    /** 所属地区（国考 / 重庆 / 深圳…）；用于专题练习按地区筛选，手工题为空串 */
    region: text('region').notNull().default(''),
    /** 题干/选项/材料/解析任一含图片（与题型正交，任何题型都可能有图） */
    hasImages: integer('has_images', { mode: 'boolean' }).notNull().default(false),
    /** 该题所有字段中的图片引用数量 */
    imageCount: integer('image_count').notNull().default(0),
    cognitiveLevel: text('cognitive_level').$type<CognitiveLevel>(),
    /** 资料分析/申论题组的共享材料 */
    material: text('material'),
    groupId: text('group_id'),
    fingerprint: text('fingerprint').notNull(),
    /** 导入批次 id（手工录入为 null；导入的题目关联到 import_batches） */
    importBatchId: text('import_batch_id'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (t) => ({
    fingerprintUnique: uniqueIndex('questions_fingerprint_uq').on(t.fingerprint),
    externalIdUnique: uniqueIndex('questions_external_id_uq').on(t.externalId),
    moduleIdx: index('questions_module_sub_diff_idx').on(
      t.module,
      t.subModule,
      t.difficulty
    ),
    sourceIdx: index('questions_source_idx').on(t.source),
    regionIdx: index('questions_region_idx').on(t.region),
    yearIdx: index('questions_year_idx').on(t.year),
    groupIdx: index('questions_group_idx').on(t.groupId),
    imageIdx: index('questions_has_images_idx').on(t.hasImages, t.module),
    createdIdx: index('questions_created_idx').on(t.createdAt)
  })
);

/* ============================== papers / paper_questions ============================== */

/** 真题卷目录（36 套国考卷等；题目通过 paper_questions 建立多对多归属） */
export const papers = sqliteTable(
  'papers',
  {
    id: text('id').primaryKey(),
    /** 清洗后的展示名：年份 + 地区 + 卷别 */
    source: text('source').notNull(),
    year: integer('year'),
    region: text('region').notNull().default(''),
    examType: text('exam_type').notNull().default(''),
    variant: text('variant').notNull().default(''),
    /** 卷面难度（粉笔 paperMeta.difficulty，1–5） */
    difficulty: real('difficulty').notNull().default(0),
    questionCount: integer('question_count').notNull().default(0),
    imageQuestionCount: integer('image_question_count').notNull().default(0),
    chapters: text('chapters', { mode: 'json' }).$type<PaperChapter[]>(),
    /** 内容包内原卷 PDF 相对路径，如 pdf/2026-guokao-xingzhengzhifa.pdf */
    pdfFile: text('pdf_file'),
    sourceUrl: text('source_url'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (t) => ({
    sourceUnique: uniqueIndex('papers_source_uq').on(t.source),
    yearIdx: index('papers_year_idx').on(t.year),
    regionIdx: index('papers_region_idx').on(t.region)
  })
);

/** 试卷—题目关联；同一道题可被多套试卷复用，sectionIndex/questionNumber 保留卷面顺序 */
export const paperQuestions = sqliteTable(
  'paper_questions',
  {
    paperId: text('paper_id')
      .notNull()
      .references(() => papers.id, { onDelete: 'cascade' }),
    questionId: text('question_id')
      .notNull()
      .references(() => questions.id, { onDelete: 'cascade' }),
    sectionIndex: integer('section_index').notNull().default(0),
    questionNumber: integer('question_number').notNull().default(0)
  },
  (t) => ({
    pk: primaryKey({ columns: [t.paperId, t.questionId] }),
    questionIdx: index('paper_questions_question_idx').on(t.questionId),
    orderIdx: index('paper_questions_order_idx').on(t.paperId, t.sectionIndex, t.questionNumber)
  })
);

/* ============================== tags ============================== */

export const tags = sqliteTable(
  'tags',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    category: text('category').notNull().default('custom')
  },
  (t) => ({
    nameUnique: uniqueIndex('tags_name_uq').on(t.name)
  })
);

export const questionTags = sqliteTable(
  'question_tags',
  {
    questionId: text('question_id')
      .notNull()
      .references(() => questions.id, { onDelete: 'cascade' }),
    tagId: text('tag_id')
      .notNull()
      .references(() => tags.id, { onDelete: 'cascade' })
  },
  (t) => ({
    pk: primaryKey({ columns: [t.questionId, t.tagId] }),
    tagIdx: index('question_tags_tag_idx').on(t.tagId)
  })
);

/* ============================== practice_sessions ============================== */

export const practiceSessions = sqliteTable(
  'practice_sessions',
  {
    id: text('id').primaryKey(),
    mode: text('mode').$type<SessionMode>().notNull(),
    title: text('title').notNull().default(''),
    /** JSON：组卷参数快照（PaperConfigSnapshot） */
    paperConfig: text('paper_config', { mode: 'json' }).$type<Record<string, unknown>>(),
    /** JSON：本会话题目 id 顺序列表（恢复练习时保持出题顺序） */
    questionIds: text('question_ids', { mode: 'json' }).$type<string[]>().notNull(),
    startedAt: integer('started_at').notNull(),
    finishedAt: integer('finished_at'),
    totalQuestions: integer('total_questions').notNull().default(0),
    answeredCount: integer('answered_count').notNull().default(0),
    correctCount: integer('correct_count').notNull().default(0),
    totalTimeSeconds: integer('total_time_seconds').notNull().default(0),
    /** 倒计时总时长；null = 正计时 */
    durationSeconds: integer('duration_seconds'),
    /** 背题模式（只浏览题目与答案，不判分、不写作答记录） */
    studyMode: integer('study_mode', { mode: 'boolean' }).notNull().default(false),
    /** 判分模式：immediate=答一题判一题；deferred=真题卷交卷后统一判分 */
    gradingMode: text('grading_mode').$type<'immediate' | 'deferred'>().notNull().default('immediate'),
    /** 最近一次真实活动时间：恢复未完成会话时用它排除关机/离线期间的墙钟时间 */
    lastActiveAt: integer('last_active_at'),
    /** 已累计的暂停时长（毫秒）；离开做题页/重开应用后仍保留 */
    pausedTotalMs: integer('paused_total_ms').notNull().default(0),
    /** 当前暂停开始时间；null = 未暂停 */
    pausedAt: integer('paused_at')
  },
  (t) => ({
    startedIdx: index('practice_sessions_started_idx').on(t.startedAt)
  })
);

/* ============================== answer_records ============================== */

export const answerRecords = sqliteTable(
  'answer_records',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => practiceSessions.id, { onDelete: 'cascade' }),
    questionId: text('question_id')
      .notNull()
      .references(() => questions.id, { onDelete: 'cascade' }),
    /** JSON：用户的作答（字母/字母数组/文本/null） */
    userAnswer: text('user_answer', { mode: 'json' }).$type<string | string[]>(),
    /** null = 主观题未自动判分 */
    isCorrect: integer('is_correct', { mode: 'boolean' }),
    timeSpentSeconds: integer('time_spent_seconds').notNull().default(0),
    errorReasonTag: text('error_reason_tag').$type<ErrorReasonTag | string>(),
    markedUncertain: integer('marked_uncertain', { mode: 'boolean' })
      .notNull()
      .default(false),
    markedFavorite: integer('marked_favorite', { mode: 'boolean' })
      .notNull()
      .default(false),
    /** 二刷次数：作答该题的历史会话数（不含当前会话） */
    redoCount: integer('redo_count').notNull().default(0),
    lastRedoAt: integer('last_redo_at'),
    answeredAt: integer('answered_at').notNull(),
    /** 判分定稿时间；null = 未判分（真题卷未交卷 / 主观题 / 仅浏览） */
    gradedAt: integer('graded_at')
  },
  (t) => ({
    sessionQuestionUnique: uniqueIndex('answer_records_session_question_uq').on(
      t.sessionId,
      t.questionId
    ),
    sessionIdx: index('answer_records_session_idx').on(t.sessionId),
    questionCorrectIdx: index('answer_records_question_correct_idx').on(
      t.questionId,
      t.isCorrect
    ),
    answeredAtIdx: index('answer_records_answered_at_idx').on(t.answeredAt),
    errorReasonIdx: index('answer_records_error_reason_idx').on(
      t.isCorrect,
      t.errorReasonTag
    ),
    favoriteIdx: index('answer_records_favorite_idx').on(t.markedFavorite)
  })
);

/* ============================== notes ============================== */

export const notes = sqliteTable(
  'notes',
  {
    id: text('id').primaryKey(),
    targetType: text('target_type').$type<NoteTargetType>().notNull(),
    targetId: text('target_id'),
    title: text('title').notNull().default(''),
    contentMarkdown: text('content_markdown').notNull().default(''),
    /** TipTap JSON（序列化字符串），用于富文本还原 */
    contentJson: text('content_json'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (t) => ({
    targetIdx: index('notes_target_idx').on(t.targetType, t.targetId),
    updatedIdx: index('notes_updated_idx').on(t.updatedAt)
  })
);

/* ============================== essay_drafts ============================== */

export const essayDrafts = sqliteTable(
  'essay_drafts',
  {
    id: text('id').primaryKey(),
    questionId: text('question_id')
      .notNull()
      .references(() => questions.id, { onDelete: 'cascade' }),
    draftContent: text('draft_content').notNull().default(''),
    aiFeedback: text('ai_feedback'),
    selfAssessmentScore: integer('self_assessment_score'),
    createdAt: integer('created_at').notNull()
  },
  (t) => ({
    questionTimeIdx: index('essay_drafts_question_time_idx').on(t.questionId, t.createdAt)
  })
);

/* ============================== ai_analyses ============================== */

export const aiAnalyses = sqliteTable(
  'ai_analyses',
  {
    id: text('id').primaryKey(),
    scope: text('scope').$type<AiScope>().notNull(),
    /** JSON：输入快照（脱敏后的统计数据），用于追溯 */
    inputSnapshot: text('input_snapshot', { mode: 'json' }).$type<Record<string, unknown>>(),
    outputMarkdown: text('output_markdown').notNull(),
    modelUsed: text('model_used').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => ({
    createdIdx: index('ai_analyses_created_idx').on(t.createdAt)
  })
);

/* ============================== special_drills ============================== */

export const specialDrills = sqliteTable(
  'special_drills',
  {
    id: text('id').primaryKey(),
    title: text('title').notNull(),
    targetModule: text('target_module').$type<ExamModule>(),
    /** JSON：目标知识点标签列表 */
    targetTags: text('target_tags', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .default([]),
    /** JSON：练习题目 id 顺序列表 */
    questionIds: text('question_ids', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .default([]),
    generatedBy: text('generated_by').$type<DrillGenerator>().notNull(),
    status: text('status').$type<DrillStatus>().notNull().default('pending'),
    createdAt: integer('created_at').notNull()
  },
  (t) => ({
    createdIdx: index('special_drills_created_idx').on(t.createdAt)
  })
);

/* ============================== app_kv（设置 / 草稿笔迹 / 高亮） ============================== */

export const appKv = sqliteTable('app_kv', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: integer('updated_at').notNull()
});

/* ============================== data_meta（数据版本/迁移标记） ============================== */

/**
 * 运行期迁移标记表。BOOTSTRAP_DDL 会建这张表，业务代码通过 key/value 记录
 * data schema 版本、最近一次索引重建时间等；与 app_kv（用户设置/草稿）分开，
 * 避免把内部迁移状态混进用户设置导出。
 */
export const dataMeta = sqliteTable('data_meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull()
});

/* ============================== wrong_book_overrides（错题本逐题覆盖） ============================== */

/**
 * 错题训练答对后用户选择「保留 / 移出」的逐题覆盖。
 * 与 question_latest_outcome 配合：最新一次答对默认移出错题本，
 * 这里可以让单题继续保留（kept）或强制移出（removed）。
 */
export const wrongBookOverrides = sqliteTable(
  'wrong_book_overrides',
  {
    questionId: text('question_id')
      .primaryKey()
      .references(() => questions.id, { onDelete: 'cascade' }),
    state: text('state').$type<'kept' | 'removed'>().notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (t) => ({
    stateIdx: index('wrong_book_overrides_state_idx').on(t.state, t.updatedAt)
  })
);

/* ============================== study_goals（学习目标：粉笔「我的 vs 目标」体系） ============================== */

/**
 * 学习目标单行表（全表最多一行，id 固定为 'default'）：
 * - targetScore：目标总分（如 75）
 * - moduleTargets：各模块目标正确率 JSON（{ verbal: 0.82, data_analysis: 0.88, ... }）
 * - examDate：考试日期（毫秒时间戳，可空）
 * 对标粉笔用户报告页右侧「正确率：我的 vs 目标」知识树（政治 65% / 常识 65% / 言语 82% / 数量 65% / 判断 75% / 资料 88%）。
 */
export const studyGoals = sqliteTable('study_goals', {
  id: text('id').primaryKey(),
  targetScore: integer('target_score').notNull().default(70),
  /** JSON：{ [module]: 0~1 目标正确率 } */
  moduleTargets: text('module_targets', { mode: 'json' })
    .$type<Record<string, number>>()
    .notNull()
    .default({}),
  examDate: integer('exam_date'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull()
});

/* ============================== import_batches（导入批次：可追溯 / 可审计） ============================== */

/**
 * 导入批次表：每次 executeImport 创建一行，记录来源文件、策略与最终统计。
 * questions.import_batch_id 关联到批次——用户可回答「哪些是上次那批进来的」，
 * 并为「按批次删除 / 按批次重打标签」等粉笔式题库管理铺路。
 */
export const importBatches = sqliteTable(
  'import_batches',
  {
    id: text('id').primaryKey(),
    /** 来源文件名（不含路径，避免泄露本地目录结构） */
    sourceFile: text('source_file').notNull().default(''),
    strategy: text('strategy').notNull(),
    format: text('format').notNull().default('json'),
    totalRows: integer('total_rows').notNull().default(0),
    imported: integer('imported').notNull().default(0),
    skipped: integer('skipped').notNull().default(0),
    overwritten: integer('overwritten').notNull().default(0),
    kept: integer('kept').notNull().default(0),
    failedCount: integer('failed_count').notNull().default(0),
    startedAt: integer('started_at').notNull(),
    finishedAt: integer('finished_at')
  },
  (t) => ({
    startedIdx: index('import_batches_started_idx').on(t.startedAt)
  })
);

/**
 * 源题库索引：粉笔题目 id -> 项目内源 JSON 文件。
 *
 * 由「地区题库」扫描 `历年试卷/题库/行测/catalog.json` 与各试卷 JSON 生成，用于：
 * - 回源校验/修复时按题目唯一 id 快速定位源文件（不必每次遍历 903 个 JSON）；
 * - 统计源数据覆盖的题位数量（题位可跨卷复用，不按题干去重）。
 */
export const sourceQuestionIndex = sqliteTable(
  'source_question_index',
  {
    externalId: text('external_id').primaryKey(),
    /**
     * 所属题库：xingce=行测（external_id 为裸粉笔 id，json_path 相对行测根）；
     * shenlun=申论（external_id 带 `shenlun-` 前缀，json_path 相对申论根）。
     * 加这一列之前，申论索引写的是裸 id（会与 13 个行测 id 撞车互相覆盖）且无法区分路径根。
     */
    subject: text('subject').$type<'xingce' | 'shenlun'>().notNull().default('xingce'),
    paperId: integer('paper_id').notNull(),
    paperSource: text('paper_source').notNull().default(''),
    /** 源 JSON 相对题库根目录的路径 */
    jsonPath: text('json_path').notNull(),
    /** 题目在该试卷 questionIds / solutions 中的顺序（从 0 开始） */
    questionIndex: integer('question_index').notNull().default(0),
    updatedAt: integer('updated_at').notNull()
  },
  (t) => ({
    paperIdx: index('source_question_index_paper_idx').on(t.paperId)
  })
);

/**
 * 回源校验/修复日志：任何自动修复都必须可追溯。
 * - repaired：字段已按源 JSON 修复
 * - unresolved：源 JSON 缺失 / 源字段为空 / 无法唯一定位，未改动数据库
 */
export const questionRepairLogs = sqliteTable(
  'question_repair_logs',
  {
    id: text('id').primaryKey(),
    questionId: text('question_id').notNull(),
    externalId: text('external_id'),
    field: text('field').notNull(),
    beforeValue: text('before_value'),
    afterValue: text('after_value'),
    /** 源 JSON 相对题库根目录的路径 */
    sourceFile: text('source_file'),
    status: text('status').notNull().default('repaired'),
    message: text('message'),
    repairedAt: integer('repaired_at').notNull()
  },
  (t) => ({
    questionIdx: index('question_repair_logs_question_idx').on(t.questionId, t.repairedAt),
    timeIdx: index('question_repair_logs_time_idx').on(t.repairedAt)
  })
);

/**
 * 统计快照表：每次交卷时写入一行，记录当时的全局统计画像。
 * 预测分趋势图、学习曲线直接从本表读时间序列，不再每次现算 answer_records 全表。
 */
export const statsSnapshots = sqliteTable(
  'stats_snapshots',
  {
    id: text('id').primaryKey(),
    /** 快照类型：session_end=交卷快照（预留 daily/manual 等） */
    kind: text('kind').notNull(),
    /** 预测分（正确率×100，与 ScoreGauge 同口径） */
    scoreEstimate: integer('score_estimate').notNull().default(0),
    /** 累计已判分作答数 / 累计答对数 */
    totalAnswers: integer('total_answers').notNull().default(0),
    totalCorrect: integer('total_correct').notNull().default(0),
    /** 关联会话（session_end 快照） */
    sessionId: text('session_id'),
    /** 本次会话得分（正确率×100） */
    sessionScore: integer('session_score'),
    /**
     * JSON：各模块正确率向量 { [module]: { accuracy, answered, correct } }。
     * P2-31：当前预测分趋势直接用 score_estimate/total_answers，不消费此列；但备份导出/导入
     * （userDataService）与测试会读写它，保留用于审计与后续分析功能。
     */
    moduleVector: text('module_vector', { mode: 'json' })
      .$type<Record<string, { accuracy: number; answered: number; correct: number }>>()
      .notNull()
      .default({}),
    capturedAt: integer('captured_at').notNull()
  },
  (t) => ({
    capturedIdx: index('stats_snapshots_captured_idx').on(t.capturedAt),
    kindIdx: index('stats_snapshots_kind_idx').on(t.kind, t.capturedAt)
  })
);

/* ============================== question_latest_outcome（每题最近一次作答，物化） ============================== */

/**
 * 物化表：每题最近一次作答的快照，替代 analytics / session / drill 服务里反复出现的
 * `ROW_NUMBER() OVER (PARTITION BY question_id ORDER BY answered_at DESC)` 窗口扫描。
 * 由 sessionService.saveAnswer 与 questionService.deleteQuestions 维护（同事务）。
 * 索引：(is_correct, answered_at) 支撑错题池；answered_at 支撑时间筛选。
 */
/** 每题全局收藏/存疑状态：v8 历史按「曾标记」回填，之后由显式切换更新。 */
export const questionLatestFlags = sqliteTable(
  'question_latest_flags',
  {
    questionId: text('question_id')
      .primaryKey()
      .references(() => questions.id, { onDelete: 'cascade' }),
    markedFavorite: integer('marked_favorite', { mode: 'boolean' }).notNull().default(false),
    markedUncertain: integer('marked_uncertain', { mode: 'boolean' }).notNull().default(false),
    favoriteAt: integer('favorite_at'),
    uncertainAt: integer('uncertain_at'),
    updatedAt: integer('updated_at').notNull()
  },
  (t) => ({
    favoriteIdx: index('question_latest_flags_favorite_idx').on(t.markedFavorite, t.favoriteAt),
    uncertainIdx: index('question_latest_flags_uncertain_idx').on(t.markedUncertain, t.uncertainAt)
  })
);

export const questionLatestOutcome = sqliteTable(
  'question_latest_outcome',
  {
    questionId: text('question_id').primaryKey(),
    isCorrect: integer('is_correct', { mode: 'boolean' }),
    answeredAt: integer('answered_at').notNull(),
    answeredCount: integer('answered_count').notNull().default(0)
  },
  (t) => ({
    correctIdx: index('question_latest_outcome_correct_idx').on(t.isCorrect, t.answeredAt),
    answeredIdx: index('question_latest_outcome_answered_idx').on(t.answeredAt)
  })
);

/**
 * 模块正确率日粒度汇总表（Q-4）：由 answer_records 上的触发器自动维护，
 * moduleSummary 直接从这里聚合，避免每次全量扫描 answer_records。
 * day = 本地自然日 YYYY-MM-DD；sum_time/sum_sq 仅统计 time_spent_seconds 非空记录（time_count 计数）。
 */
export const moduleDailyStats = sqliteTable(
  'module_daily_stats',
  {
    day: text('day').notNull(),
    module: text('module').notNull(),
    answered: integer('answered').notNull().default(0),
    correct: integer('correct').notNull().default(0),
    timeCount: integer('time_count').notNull().default(0),
    sumTime: real('sum_time').notNull().default(0),
    sumSq: real('sum_sq').notNull().default(0)
  },
  (t) => ({
    pk: primaryKey({ columns: [t.day, t.module] })
  })
);

/* ============================== relations ============================== */

export const questionsRelations = relations(questions, ({ many }) => ({
  questionTags: many(questionTags),
  answerRecords: many(answerRecords),
  notes: many(notes),
  essayDrafts: many(essayDrafts)
}));

export const tagsRelations = relations(tags, ({ many }) => ({
  questionTags: many(questionTags)
}));

export const questionTagsRelations = relations(questionTags, ({ one }) => ({
  question: one(questions, {
    fields: [questionTags.questionId],
    references: [questions.id]
  }),
  tag: one(tags, { fields: [questionTags.tagId], references: [tags.id] })
}));

export const practiceSessionsRelations = relations(practiceSessions, ({ many }) => ({
  answerRecords: many(answerRecords)
}));

export const answerRecordsRelations = relations(answerRecords, ({ one }) => ({
  session: one(practiceSessions, {
    fields: [answerRecords.sessionId],
    references: [practiceSessions.id]
  }),
  question: one(questions, {
    fields: [answerRecords.questionId],
    references: [questions.id]
  })
}));

export const notesRelations = relations(notes, ({ one }) => ({
  question: one(questions, {
    fields: [notes.targetId],
    references: [questions.id]
  })
}));

export const essayDraftsRelations = relations(essayDrafts, ({ one }) => ({
  question: one(questions, {
    fields: [essayDrafts.questionId],
    references: [questions.id]
  })
}));

/* ============================== 推导类型 ============================== */

export type QuestionRow = typeof questions.$inferSelect;
export type NewQuestionRow = typeof questions.$inferInsert;
export type TagRow = typeof tags.$inferSelect;
export type QuestionTagRow = typeof questionTags.$inferSelect;
export type PracticeSessionRow = typeof practiceSessions.$inferSelect;
export type AnswerRecordRow = typeof answerRecords.$inferSelect;
export type NoteRow = typeof notes.$inferSelect;
export type EssayDraftRow = typeof essayDrafts.$inferSelect;
export type AiAnalysisRow = typeof aiAnalyses.$inferSelect;
export type SpecialDrillRow = typeof specialDrills.$inferSelect;
export type AppKvRow = typeof appKv.$inferSelect;
export type StudyGoalRow = typeof studyGoals.$inferSelect;
export type StatsSnapshotRow = typeof statsSnapshots.$inferSelect;
export type QuestionLatestFlagsRow = typeof questionLatestFlags.$inferSelect;
export type QuestionLatestOutcomeRow = typeof questionLatestOutcome.$inferSelect;
export type SourceQuestionIndexRow = typeof sourceQuestionIndex.$inferSelect;
export type QuestionRepairLogRow = typeof questionRepairLogs.$inferSelect;
export type ModuleDailyStatsRow = typeof moduleDailyStats.$inferSelect;
