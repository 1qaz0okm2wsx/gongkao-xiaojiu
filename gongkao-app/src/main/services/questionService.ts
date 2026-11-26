/**
 * services/questionService.ts — 题库管理领域服务（提示词 3）。
 * 列表筛选、详情、增删改（含完整性校验与指纹查重）、标签、全库查重合并。
 */
import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import type {
  AnswerRecordView,
  NoteSummary,
  PageRes,
  Question,
  QuestionHistory,
  QuestionSummary,
  Tag
} from '@shared/types';
import type { DbContext } from '@main/db/client';
import { ATTEMPTED_SQL } from '@main/db/sql';
import {
  answerRecords,
  notes,
  practiceSessions,
  questionTags,
  questions,
  specialDrills,
  tags,
  type AnswerRecordRow,
  type NoteRow,
  type QuestionRow
} from '@main/db/schema';
import { computeFingerprint } from './fingerprint';
import { normalizeChoiceAnswer } from './grade';
import { queryAll, queryOne, type SqlParam } from '@main/db/sql';
import type { SaveQuestionReq, ListQuestionsReq } from '@main/ipc/contract';

/* ============================== 行映射 ============================== */

export function rowToQuestion(row: QuestionRow, tagNames: string[] = []): Question {
  return {
    id: row.id,
    type: row.type,
    stem: row.stem,
    options: row.options ?? null,
    correctAnswer: row.correctAnswer,
    explanation: row.explanation,
    module: row.module,
    subModule: row.subModule,
    difficulty: row.difficulty,
    source: row.source,
    year: row.year ?? null,
    cognitiveLevel: row.cognitiveLevel ?? null,
    material: row.material ?? null,
    groupId: row.groupId ?? null,
    fingerprint: row.fingerprint,
    tags: tagNames,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

function recordToView(row: AnswerRecordRow): AnswerRecordView {
  return {
    id: row.id,
    sessionId: row.sessionId,
    questionId: row.questionId,
    userAnswer: row.userAnswer ?? null,
    isCorrect: row.isCorrect ?? null,
    timeSpentSeconds: row.timeSpentSeconds,
    errorReasonTag: row.errorReasonTag ?? null,
    markedUncertain: row.markedUncertain,
    markedFavorite: row.markedFavorite,
    redoCount: row.redoCount,
    answeredAt: row.answeredAt
  };
}

function noteToSummary(row: NoteRow): NoteSummary {
  return {
    id: row.id,
    targetType: row.targetType,
    targetId: row.targetId ?? null,
    title: row.title,
    excerpt: row.contentMarkdown.slice(0, 120),
    updatedAt: row.updatedAt
  };
}

/* ============================== 列表（原生 SQL 动态筛选） ============================== */

interface ListRow {
  id: string;
  type: Question['type'];
  stem: string;
  module: Question['module'];
  sub_module: string;
  difficulty: number;
  source: string;
  year: number | null;
  created_at: number;
  has_note: number;
  favorite: number;
  wrong: number;
}

function buildListFilters(filters: ListQuestionsReq['filters']): { whereSql: string; params: SqlParam[] } {
  const clauses: string[] = [];
  const params: SqlParam[] = [];

  if (filters.modules !== undefined && filters.modules.length > 0) {
    clauses.push(`q.module IN (${filters.modules.map(() => '?').join(',')})`);
    params.push(...filters.modules);
  }
  if (filters.types !== undefined && filters.types.length > 0) {
    clauses.push(`q.type IN (${filters.types.map(() => '?').join(',')})`);
    params.push(...filters.types);
  }
  if (filters.difficultyMin !== undefined) {
    clauses.push('q.difficulty >= ?');
    params.push(filters.difficultyMin);
  }
  if (filters.difficultyMax !== undefined) {
    clauses.push('q.difficulty <= ?');
    params.push(filters.difficultyMax);
  }
  if (filters.year !== undefined) {
    clauses.push('q.year = ?');
    params.push(filters.year);
  }
  if (filters.source !== undefined && filters.source.length > 0) {
    clauses.push('q.source LIKE ?');
    params.push(`%${filters.source}%`);
  }
  if (filters.subModule !== undefined && filters.subModule.length > 0) {
    clauses.push('q.sub_module LIKE ?');
    params.push(`%${filters.subModule}%`);
  }
  if (filters.tagIds !== undefined && filters.tagIds.length > 0) {
    clauses.push(
      `q.id IN (SELECT question_id FROM question_tags WHERE tag_id IN (${filters.tagIds.map(() => '?').join(',')}))`
    );
    params.push(...filters.tagIds);
  }
  if (filters.keyword !== undefined && filters.keyword.length > 0) {
    clauses.push('(q.stem LIKE ? OR q.explanation LIKE ?)');
    params.push(`%${filters.keyword}%`, `%${filters.keyword}%`);
  }
  if (filters.hasNote === true) {
    clauses.push(
      "EXISTS (SELECT 1 FROM notes n WHERE n.target_type = 'question' AND n.target_id = q.id)"
    );
  }
  if (filters.favoriteOnly === true) {
    clauses.push(
      'EXISTS (SELECT 1 FROM answer_records ar WHERE ar.question_id = q.id AND ar.marked_favorite = 1)'
    );
  }
  if (filters.wrongOnly === true) {
    clauses.push(
      'EXISTS (SELECT 1 FROM answer_records ar WHERE ar.question_id = q.id AND ar.is_correct = 0)'
    );
  }
  return { whereSql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

const SORTS: Record<NonNullable<ListQuestionsReq['sort']>, string> = {
  created_desc: 'ORDER BY q.created_at DESC',
  created_asc: 'ORDER BY q.created_at ASC',
  difficulty_asc: 'ORDER BY q.difficulty ASC, q.created_at DESC',
  difficulty_desc: 'ORDER BY q.difficulty DESC, q.created_at DESC'
};

export function listQuestions(ctx: DbContext, req: ListQuestionsReq): PageRes<QuestionSummary> {
  const { whereSql, params } = buildListFilters(req.filters);
  const orderSql = req.sort !== undefined ? SORTS[req.sort] : SORTS['created_desc'];

  const countRow = queryOne<{ c: number }>(
    ctx.raw,
    `SELECT COUNT(*) AS c FROM questions q ${whereSql}`,
    params
  );

  const rows = queryAll<ListRow>(
    ctx.raw,
    `SELECT q.id, q.type, q.stem, q.module, q.sub_module, q.difficulty, q.source, q.year, q.created_at,
            EXISTS(SELECT 1 FROM notes n WHERE n.target_type = 'question' AND n.target_id = q.id) AS has_note,
            EXISTS(SELECT 1 FROM answer_records ar WHERE ar.question_id = q.id AND ar.marked_favorite = 1) AS favorite,
            EXISTS(SELECT 1 FROM answer_records ar WHERE ar.question_id = q.id AND ar.is_correct = 0) AS wrong
     FROM questions q
     ${whereSql}
     ${orderSql}
     LIMIT ? OFFSET ?`,
    [...params, req.pageSize, (req.page - 1) * req.pageSize]
  );

  const items: QuestionSummary[] = rows.map((r) => ({
    id: r.id,
    type: r.type,
    stem: r.stem,
    module: r.module,
    subModule: r.sub_module,
    difficulty: r.difficulty,
    source: r.source,
    year: r.year,
    hasNote: r.has_note === 1,
    favorite: r.favorite === 1,
    wrong: r.wrong === 1,
    createdAt: r.created_at
  }));

  return {
    items,
    total: countRow?.c ?? 0,
    page: req.page,
    pageSize: req.pageSize
  };
}

/* ============================== 详情 / 保存 / 删除 ============================== */

function loadTagNames(ctx: DbContext, questionId: string): string[] {
  const rows = ctx.orm
    .select({ name: tags.name })
    .from(questionTags)
    .innerJoin(tags, eq(questionTags.tagId, tags.id))
    .where(eq(questionTags.questionId, questionId))
    .all();
  return rows.map((r) => r.name);
}

export function getQuestionDetail(
  ctx: DbContext,
  id: string
): { question: Question; records: AnswerRecordView[]; notes: NoteSummary[] } | null {
  const found = ctx.orm.select().from(questions).where(eq(questions.id, id)).all();
  const row = found[0];
  if (row === undefined) return null;

  const recordRows = ctx.orm
    .select()
    .from(answerRecords)
    .where(eq(answerRecords.questionId, id))
    .all();
  const noteRows = ctx.orm
    .select()
    .from(notes)
    .where(and(eq(notes.targetType, 'question'), eq(notes.targetId, id)))
    .all();

  return {
    question: rowToQuestion(row, loadTagNames(ctx, id)),
    records: recordRows.map(recordToView).sort((a, b) => b.answeredAt - a.answeredAt),
    notes: noteRows.map(noteToSummary)
  };
}

/** 保存前的完整性校验（提示词 3）：题干非空、选择题至少 2 个选项、答案合法 */
export function validateQuestionInput(req: SaveQuestionReq): string | null {
  if (req.stem.trim().length === 0) return '题干不能为空';
  const isChoice = req.type === 'single_choice' || req.type === 'multiple_choice';
  if (isChoice) {
    const optionCount = req.options !== null ? Object.keys(req.options).length : 0;
    if (optionCount < 2) return '选择题至少需要 2 个选项';
    if (!Array.isArray(req.correctAnswer)) return '选择题答案必须为选项字母数组';
    const validLetters =
      req.options !== null ? new Set(Object.keys(req.options).map((k) => k.toUpperCase())) : new Set();
    for (const letter of req.correctAnswer) {
      if (!validLetters.has(letter.toUpperCase())) return `答案字母 ${letter} 不在选项中`;
    }
    if (req.type === 'single_choice' && req.correctAnswer.length !== 1) {
      return '单选题有且仅有一个正确答案';
    }
    if (req.type === 'multiple_choice' && req.correctAnswer.length < 1) {
      return '多选题至少一个正确答案';
    }
  } else if (typeof req.correctAnswer !== 'string' || req.correctAnswer.trim().length === 0) {
    return '正确答案不能为空';
  }
  return null;
}

function ensureTagIds(ctx: DbContext, names: readonly string[]): string[] {
  const ids: string[] = [];
  for (const name of names) {
    const trimmed = name.trim();
    if (trimmed.length === 0) continue;
    const existing = ctx.orm.select().from(tags).where(eq(tags.name, trimmed)).all();
    const found = existing[0];
    if (found !== undefined) {
      ids.push(found.id);
      continue;
    }
    const inserted = ctx.orm
      .insert(tags)
      .values({ id: randomUUID(), name: trimmed, category: 'custom' })
      .returning()
      .all();
    const created = inserted[0];
    if (created !== undefined) ids.push(created.id);
  }
  return ids;
}

function replaceTags(ctx: DbContext, questionId: string, names: readonly string[]): void {
  ctx.orm.delete(questionTags).where(eq(questionTags.questionId, questionId)).run();
  for (const tagId of ensureTagIds(ctx, names)) {
    ctx.orm.insert(questionTags).values({ questionId, tagId }).onConflictDoNothing().run();
  }
}

/** 保存（新建或更新）。指纹变化导致的唯一冲突返回 null 由调用方提示。 */
export function saveQuestion(ctx: DbContext, req: SaveQuestionReq): { id: string } | 'duplicate' {
  const fingerprint = computeFingerprint(req.stem);
  const now = Date.now();
  const choiceAnswer =
    req.type === 'single_choice' || req.type === 'multiple_choice'
      ? normalizeChoiceAnswer(req.correctAnswer as string[])
      : (req.correctAnswer as string);

  if (req.id !== undefined) {
    const existing = ctx.orm.select().from(questions).where(eq(questions.id, req.id)).all();
    const row = existing[0];
    if (row === undefined) throw new Error(`题目不存在: ${req.id}`);
    if (row.fingerprint !== fingerprint) {
      const clash = ctx.orm
        .select({ id: questions.id })
        .from(questions)
        .where(eq(questions.fingerprint, fingerprint))
        .all();
      if (clash.length > 0 && clash[0]?.id !== req.id) return 'duplicate';
    }
    ctx.orm
      .update(questions)
      .set({
        type: req.type,
        stem: req.stem,
        options: req.options,
        correctAnswer: choiceAnswer,
        explanation: req.explanation,
        module: req.module,
        subModule: req.subModule,
        difficulty: req.difficulty,
        source: req.source,
        year: req.year,
        cognitiveLevel: req.cognitiveLevel,
        material: req.material,
        groupId: req.groupId,
        fingerprint,
        updatedAt: now
      })
      .where(eq(questions.id, req.id))
      .run();
    replaceTags(ctx, req.id, req.tags);
    return { id: req.id };
  }

  const clash = ctx.orm
    .select({ id: questions.id })
    .from(questions)
    .where(eq(questions.fingerprint, fingerprint))
    .all();
  if (clash.length > 0) return 'duplicate';

  const newId = randomUUID();
  ctx.orm
    .insert(questions)
    .values({
      id: newId,
      type: req.type,
      stem: req.stem,
      options: req.options,
      correctAnswer: choiceAnswer,
      explanation: req.explanation,
      module: req.module,
      subModule: req.subModule,
      difficulty: req.difficulty,
      source: req.source,
      year: req.year,
      cognitiveLevel: req.cognitiveLevel,
      material: req.material,
      groupId: req.groupId,
      fingerprint,
      createdAt: now,
      updatedAt: now
    })
    .run();
  replaceTags(ctx, newId, req.tags);
  return { id: newId };
}

export function deleteQuestions(ctx: DbContext, ids: string[]): number {
  if (ids.length === 0) return 0;
  const idSet = new Set(ids);
  ctx.orm.transaction(() => {
    // 外键级联（PRAGMA foreign_keys=ON）自动清理：answer_records / essay_drafts / question_tags。
    // 软引用与 JSON 数组字段需手工清洗：
    // 1) notes.targetId 无外键 → 直接删除指向死题的笔记
    ctx.orm
      .delete(notes)
      .where(and(eq(notes.targetType, 'question'), inArray(notes.targetId, ids)))
      .run();
    // 2) 删除题目本体（先删以触发外键级联清理作答记录，后续计数重算才准确）
    ctx.orm.delete(questions).where(inArray(questions.id, ids)).run();
    // 3) specialDrills.questionIds JSON 数组 → 剔除死题；题目清空的专题连带删除
    const drills = ctx.orm.select().from(specialDrills).all();
    for (const d of drills) {
      const kept = d.questionIds.filter((id) => !idSet.has(id));
      if (kept.length === d.questionIds.length) continue;
      if (kept.length === 0) {
        ctx.orm.delete(specialDrills).where(eq(specialDrills.id, d.id)).run();
      } else {
        ctx.orm
          .update(specialDrills)
          .set({ questionIds: kept })
          .where(eq(specialDrills.id, d.id))
          .run();
      }
    }
    // 4) practice_sessions.questionIds JSON 数组 → 剔除死题并重算物化计数
    const sessions = ctx.orm.select().from(practiceSessions).all();
    for (const s of sessions) {
      const kept = s.questionIds.filter((id) => !idSet.has(id));
      if (kept.length === s.questionIds.length) continue;
      const agg = queryOne<{ answered: number; correct: number }>(
        ctx.raw,
        `SELECT COUNT(*) AS answered, COALESCE(SUM(is_correct), 0) AS correct
         FROM answer_records WHERE session_id = ? AND ${ATTEMPTED_SQL}`,
        [s.id]
      );
      ctx.orm
        .update(practiceSessions)
        .set({
          questionIds: kept,
          totalQuestions: kept.length,
          answeredCount: agg?.answered ?? 0,
          correctCount: agg?.correct ?? 0
        })
        .where(eq(practiceSessions.id, s.id))
        .run();
    }
  });
  return ids.length;
}

/* ============================== 全库查重 / 合并 ============================== */

/**
 * 合并重复题：保留 keepId，删除 removeIds。
 * 关联数据迁移策略：
 * - answer_records：逐条改挂到 keepId；若该记录的 (session_id, keepId) 已存在则丢弃记录。
 * - notes：target_id 改挂到 keepId（笔记无唯一约束）。
 */
export function mergeDuplicates(ctx: DbContext, keepId: string, removeIds: string[]): void {
  if (removeIds.includes(keepId)) throw new Error('removeIds 不能包含保留的题目');
  ctx.orm.transaction(() => {
    const records = ctx.orm
      .select()
      .from(answerRecords)
      .where(inArray(answerRecords.questionId, removeIds))
      .all();
    for (const record of records) {
      const conflict = ctx.orm
        .select({ id: answerRecords.id })
        .from(answerRecords)
        .where(
          and(eq(answerRecords.sessionId, record.sessionId), eq(answerRecords.questionId, keepId))
        )
        .all();
      if (conflict.length > 0) {
        ctx.orm.delete(answerRecords).where(eq(answerRecords.id, record.id)).run();
      } else {
        ctx.orm
          .update(answerRecords)
          .set({ questionId: keepId })
          .where(eq(answerRecords.id, record.id))
          .run();
      }
    }
    ctx.orm
      .update(notes)
      .set({ targetId: keepId })
      .where(and(eq(notes.targetType, 'question'), inArray(notes.targetId, removeIds)))
      .run();
    ctx.orm.delete(questions).where(inArray(questions.id, removeIds)).run();
  });
}

/* ============================== 标签 ============================== */

/** 把落库的 user_answer 归一为可读标签：多选数组取字母排序拼接，文本直接返回 */
function formatWrongAnswerLabel(raw: string | null): string | null {
  if (raw === null) return null;
  const text = raw.trim();
  if (text === '') return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (Array.isArray(parsed)) {
      const letters = parsed.filter((item): item is string => typeof item === 'string');
      if (letters.length > 0) return letters.slice().sort().join('');
      return null;
    }
    if (typeof parsed === 'string') return parsed;
  } catch {
    // 非 JSON（单选/判断题的答案文本），走下面的原样返回
  }
  return text;
}

/**
 * 题目历史作答统计（单机版"全站正确率"：解析面板展示个人历史对比）。
 * 同时给出「易错项」：历史错选（is_correct=0）中被选次数最多的答案，
 * 单机版用个人数据替代粉笔解析页的全站易错项。
 */
export function getQuestionHistory(ctx: DbContext, id: string): QuestionHistory {
  const row = queryOne<{ attempts: number; correct: number }>(
    ctx.raw,
    `SELECT COUNT(*) AS attempts, COALESCE(SUM(is_correct), 0) AS correct
     FROM answer_records WHERE question_id = ? AND is_correct IS NOT NULL`,
    [id]
  );
  const attempts = row?.attempts ?? 0;
  const correct = row?.correct ?? 0;

  const wrongRows = queryAll<{ user_answer: string | null }>(
    ctx.raw,
    `SELECT user_answer FROM answer_records
     WHERE question_id = ? AND is_correct = 0 AND user_answer IS NOT NULL`,
    [id]
  );
  const counts = new Map<string, number>();
  for (const wrong of wrongRows) {
    const label = formatWrongAnswerLabel(wrong.user_answer);
    if (label === null) continue;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  let topWrong: string | null = null;
  let topWrongCount = 0;
  for (const [label, count] of counts) {
    // 次数优先；平局按标签升序取稳定项
    if (count > topWrongCount || (count === topWrongCount && label < (topWrong ?? ''))) {
      topWrong = label;
      topWrongCount = count;
    }
  }
  return { attempts, correct, topWrong, topWrongCount };
}

export function listTags(ctx: DbContext): Tag[] {
  const rows = ctx.orm.select().from(tags).all();
  return rows.map((r) => ({ id: r.id, name: r.name, category: r.category }));
}

export function createTag(ctx: DbContext, name: string, category: string): Tag {
  const existing = ctx.orm.select().from(tags).where(eq(tags.name, name)).all();
  const found = existing[0];
  if (found !== undefined) {
    return { id: found.id, name: found.name, category: found.category };
  }
  const inserted = ctx.orm
    .insert(tags)
    .values({ id: randomUUID(), name, category })
    .returning()
    .all();
  const created = inserted[0];
  if (created === undefined) throw new Error('创建标签失败');
  return { id: created.id, name: created.name, category: created.category };
}

/** 统计某模块下已作答的记录数（供诊断跳转） */
export function answeredCountForModule(ctx: DbContext, module: string): number {
  const row = queryOne<{ c: number }>(
    ctx.raw,
    `SELECT COUNT(*) AS c FROM answer_records ar JOIN questions q ON q.id = ar.question_id
     WHERE q.module = ? AND ar.is_correct IS NOT NULL`,
    [module]
  );
  return row?.c ?? 0;
}
