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
    cognitiveLevel: text('cognitive_level').$type<CognitiveLevel>(),
    /** 资料分析/申论题组的共享材料 */
    material: text('material'),
    groupId: text('group_id'),
    fingerprint: text('fingerprint').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (t) => ({
    fingerprintUnique: uniqueIndex('questions_fingerprint_uq').on(t.fingerprint),
    moduleIdx: index('questions_module_sub_diff_idx').on(
      t.module,
      t.subModule,
      t.difficulty
    ),
    sourceIdx: index('questions_source_idx').on(t.source),
    yearIdx: index('questions_year_idx').on(t.year),
    groupIdx: index('questions_group_idx').on(t.groupId),
    createdIdx: index('questions_created_idx').on(t.createdAt)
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
    durationSeconds: integer('duration_seconds')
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
    answeredAt: integer('answered_at').notNull()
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
