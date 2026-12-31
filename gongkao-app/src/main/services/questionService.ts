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
import { computeDtoFingerprint, computeFingerprint } from './fingerprint';
import { rememberDeletedQuestions } from './deletedQuestionsService';
import { hasAnswerValue, summarizeStem } from '@shared/text';
import { deleteNoteFts } from '@main/db/client';
import { deleteHighlightsForQuestions } from './essayService';
import { dropLatestOutcomes, refreshLatestOutcome, setLatestFlag } from './latestOutcome';
import { knowledgeWhereSql, wrongBookScopeSql } from './analytics';
import { normalizeChoiceAnswer } from './grade';
import { countQuestionImages } from './imageStats';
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
    externalId: row.externalId ?? null,
    region: row.region,
    hasImages: row.hasImages,
    imageCount: row.imageCount,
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
  has_images: number;
  image_count: number;
  created_at: number;
  has_note: number;
  favorite: number;
  wrong: number;
}

/** 题库列表筛选 SQL 构造（question:list 与 question:export 共用，保证「当前筛选」导出口径一致） */
export function buildListFilters(filters: ListQuestionsReq['filters']): { whereSql: string; params: SqlParam[] } {
  const clauses: string[] = [];
  const params: SqlParam[] = [];

  // 题库范围：历年试卷题目通过 paper_questions 标记，与专题题库严格分开。
  if (filters.scope === 'topic') {
    clauses.push('NOT EXISTS (SELECT 1 FROM paper_questions pq WHERE pq.question_id = q.id)');
  } else if (filters.scope === 'paper') {
    clauses.push('EXISTS (SELECT 1 FROM paper_questions pq WHERE pq.question_id = q.id)');
  }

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
  if (filters.hasImages !== undefined) {
    clauses.push('q.has_images = ?');
    params.push(filters.hasImages ? 1 : 0);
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
      'EXISTS (SELECT 1 FROM question_latest_flags qf WHERE qf.question_id = q.id AND qf.marked_favorite = 1)'
    );
  }
  if (filters.wrongOnly === true) {
    // 与错题本 / 知识树 / 组卷统一：复用 analytics 的同一段 SQL。
    // 必须带上 wrongAutoRemove 与逐题覆盖（kept/removed）：否则错题训练选择「保留」后，
    // 列表仍按「最近一次答对即移出」把题删掉，和页面统计/知识树口径互相矛盾。
    clauses.push(
      knowledgeWhereSql('wrong', 'q', {
        wrongAutoRemove: filters.wrongAutoRemove,
        sinceMs: filters.activitySinceMs,
        untilMs: filters.activityUntilMs
      })
    );
  }
  // 错题本 / 收藏 / 笔记页的「录入时间」筛选：按各自最新事件时间过滤
  if (filters.knowledgeKind !== undefined) {
    if (filters.knowledgeKind === 'wrong') {
      // wrongOnly 已经在上面用 knowledgeWhereSql 统一处理了时间与 kept/removed；
      // 这里再叠一层「最近一次仍错」会把 kept 的题重新排除。
      if (filters.wrongOnly !== true) {
        if (filters.activitySinceMs !== undefined) {
          clauses.push(
            'EXISTS (SELECT 1 FROM question_latest_outcome qlo WHERE qlo.question_id = q.id AND qlo.is_correct = 0 AND qlo.answered_at >= ?)'
          );
          params.push(filters.activitySinceMs);
        }
        if (filters.activityUntilMs !== undefined) {
          clauses.push(
            'EXISTS (SELECT 1 FROM question_latest_outcome qlo WHERE qlo.question_id = q.id AND qlo.is_correct = 0 AND qlo.answered_at <= ?)'
          );
          params.push(filters.activityUntilMs);
        }
      }
    } else if (filters.knowledgeKind === 'favorite') {
      if (filters.activitySinceMs !== undefined) {
        clauses.push(
          'EXISTS (SELECT 1 FROM question_latest_flags qf WHERE qf.question_id = q.id AND qf.marked_favorite = 1 AND qf.favorite_at >= ?)'
        );
        params.push(filters.activitySinceMs);
      }
      if (filters.activityUntilMs !== undefined) {
        clauses.push(
          'EXISTS (SELECT 1 FROM question_latest_flags qf WHERE qf.question_id = q.id AND qf.marked_favorite = 1 AND qf.favorite_at <= ?)'
        );
        params.push(filters.activityUntilMs);
      }
    } else {
      if (filters.activitySinceMs !== undefined) {
        clauses.push(
          "EXISTS (SELECT 1 FROM notes n WHERE n.target_type = 'question' AND n.target_id = q.id AND n.updated_at >= ?)"
        );
        params.push(filters.activitySinceMs);
      }
      if (filters.activityUntilMs !== undefined) {
        clauses.push(
          "EXISTS (SELECT 1 FROM notes n WHERE n.target_type = 'question' AND n.target_id = q.id AND n.updated_at <= ?)"
        );
        params.push(filters.activityUntilMs);
      }
    }
  }
  return { whereSql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

const SORTS: Record<NonNullable<ListQuestionsReq['sort']>, string> = {
  created_desc: 'ORDER BY q.created_at DESC',
  created_asc: 'ORDER BY q.created_at ASC',
  difficulty_asc: 'ORDER BY q.difficulty ASC, q.created_at DESC',
  difficulty_desc: 'ORDER BY q.difficulty DESC, q.created_at DESC'
};

function questionSummary(items: ListRow[]): QuestionSummary[] {
  return items.map((r) => ({
    id: r.id,
    type: r.type,
    // 题库列表只展示题干预览：把内嵌图片压缩成占位符，避免把 base64 当文本渲染。
    stem: summarizeStem(r.stem),
    module: r.module,
    subModule: r.sub_module,
    difficulty: r.difficulty,
    source: r.source,
    year: r.year,
    hasImages: r.has_images === 1,
    imageCount: r.image_count,
    hasNote: r.has_note === 1,
    favorite: r.favorite === 1,
    wrong: r.wrong === 1,
    createdAt: r.created_at
  }));
}

/** 列表/摘要中的题干预览：保留文字，把 data URI 图片替换为 [图片]（实现见 shared/text） */
export { summarizeStem };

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
    `SELECT q.id, q.type, q.stem, q.module, q.sub_module, q.difficulty, q.source, q.year,
            q.has_images, q.image_count, q.created_at,
            EXISTS(SELECT 1 FROM notes n WHERE n.target_type = 'question' AND n.target_id = q.id) AS has_note,
            EXISTS(SELECT 1 FROM question_latest_flags qf WHERE qf.question_id = q.id AND qf.marked_favorite = 1) AS favorite,
            CASE WHEN ${wrongBookScopeSql('q')} THEN 1 ELSE 0 END AS wrong
     FROM questions q
     ${whereSql}
     ${orderSql}
     LIMIT ? OFFSET ?`,
    [...params, req.pageSize, (req.page - 1) * req.pageSize]
  );

  const items = questionSummary(rows);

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

/**
 * 同步题组材料到同组全部题目。
 *
 * 背景：材料当前存在 `questions.material`（每题一份冗余）。这带来一个真实的一致性缺陷：
 * 在编辑器里修改题组中某一题的材料时，同组其他题仍显示旧材料，用户看到的题组被割裂。
 * 这里以「最后一次编辑为准」把材料广播到同组（含 groupId 为空的保护）。
 *
 * 注意：这是对「冗余存储」的收敛补丁，不是根治。彻底方案是 materials 表 + questions.material_id
 * （见 docs/backend-review-notes.md P1-4），但那需要大规模数据迁移，留待专门一轮。
 */
export function syncGroupMaterial(
  ctx: DbContext,
  groupId: string,
  material: string | null,
  now: number = Date.now()
): number {
  if (groupId === '') return 0;
  // 材料变化可能新增/删除图片：同组每题都要按新 material 重算 has_images/image_count，
  // 否则题库「只看图片题」、试卷图片题统计会漏掉这些题。
  const rows = ctx.orm
    .select({
      id: questions.id,
      stem: questions.stem,
      options: questions.options,
      explanation: questions.explanation
    })
    .from(questions)
    .where(eq(questions.groupId, groupId))
    .all();
  for (const row of rows) {
    const imageCount = countQuestionImages({
      stem: row.stem,
      options: row.options ?? null,
      material,
      explanation: row.explanation
    });
    ctx.orm
      .update(questions)
      .set({ material, hasImages: imageCount > 0, imageCount, updatedAt: now })
      .where(eq(questions.id, row.id))
      .run();
  }
  return rows.length;
}

/** 题组信息（编辑器用：展示该题所在题组的题目数，提示材料会同步） */
export function groupInfo(
  ctx: DbContext,
  groupId: string
): { questionCount: number; material: string | null } | null {
  if (groupId === '') return null;
  const rows = queryAll<{ id: string; material: string | null }>(
    ctx.raw,
    'SELECT id, material FROM questions WHERE group_id = ?',
    [groupId]
  );
  if (rows.length === 0) return null;
  return { questionCount: rows.length, material: rows[0]?.material ?? null };
}

/** 保存（新建或更新）。指纹变化导致的唯一冲突返回 null 由调用方提示。 */
export function saveQuestion(ctx: DbContext, req: SaveQuestionReq): { id: string } | 'duplicate' {
  // 手工编辑同样必须满足与导入一致的基本完整性：选择题必须有选项、答案必须在选项内。
  // 此前 validateQuestionInput 只在测试里被调用，界面保存路径没有防线。
  // 非选择题（判断/填空/申论）允许参考答案为空（例如只有题面和用户草稿的申论题）。
  if (req.type === 'single_choice' || req.type === 'multiple_choice') {
    const invalid = validateQuestionInput(req);
    if (invalid !== null) throw new Error(invalid);
  } else if (req.stem.trim().length === 0) {
    throw new Error('题干不能为空');
  }
  // 手工新建使用普通题干指纹；更新内容包/源题库题时必须沿用 externalId 作为
  // fingerprintKey，否则编辑任意字段都会把「带 key 指纹」改成普通指纹：
  //  - 同题干的其他内容包题会与它撞唯一索引，导致后续保存被查重拦截；
  //  - 内容包重导入按旧 keyed 指纹匹配不到，转而按 externalId 插入，触发唯一约束，
  //    最终整包因卷面题位不足而失败。
  const baseFingerprint = computeFingerprint(req.stem);
  const now = Date.now();
  const imageCount = countQuestionImages({
    stem: req.stem,
    options: req.options,
    material: req.material,
    explanation: req.explanation
  });
  const hasImages = imageCount > 0;
  const choiceAnswer =
    req.type === 'single_choice' || req.type === 'multiple_choice'
      ? normalizeChoiceAnswer(req.correctAnswer as string[])
      : (req.correctAnswer as string);

  if (req.id !== undefined) {
    const existing = ctx.orm.select().from(questions).where(eq(questions.id, req.id)).all();
    const row = existing[0];
    if (row === undefined) throw new Error(`题目不存在: ${req.id}`);
    const fingerprint =
      row.externalId !== null && row.externalId.trim() !== ''
        ? computeDtoFingerprint({ stem: req.stem, fingerprintKey: row.externalId })
        : baseFingerprint;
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
        hasImages,
        imageCount,
        cognitiveLevel: req.cognitiveLevel,
        material: req.material,
        groupId: req.groupId,
        fingerprint,
        updatedAt: now
      })
      .where(eq(questions.id, req.id))
      .run();
    // 题组一致性：材料在每题各存一份（分布式冗余），编辑其中一题的材料必须同步到同组其他题，
    // 否则同一题组会出现「不同题目显示不同材料」的数据不一致。
    // 仅在「该题属于某题组」且「材料确实变化」时同步，避免无谓写放大。
    if (req.groupId !== null && req.groupId !== '' && row.material !== req.material) {
      syncGroupMaterial(ctx, req.groupId, req.material, now);
    }
    replaceTags(ctx, req.id, req.tags);
    return { id: req.id };
  }

  const clash = ctx.orm
    .select({ id: questions.id })
    .from(questions)
    .where(eq(questions.fingerprint, baseFingerprint))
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
      hasImages,
      imageCount,
      cognitiveLevel: req.cognitiveLevel,
      material: req.material,
      groupId: req.groupId,
      fingerprint: baseFingerprint,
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
  // 试卷—题目是多对多且卷面题号/题量必须保持原样：
  // 删除仍属于某套真题卷的题会让整卷缺题，直接拒绝并说明是哪几套卷。
  const placeholdersForCheck = ids.map(() => '?').join(',');
  const linkedPapers = queryAll<{ source: string }>(
    ctx.raw,
    `SELECT DISTINCT p.source AS source
     FROM paper_questions pq JOIN papers p ON p.id = pq.paper_id
     WHERE pq.question_id IN (${placeholdersForCheck})
       AND p.id NOT LIKE 'fenbi-compose-%'
       AND p.source NOT LIKE '智能组卷%'`,
    [...ids]
  );
  if (linkedPapers.length > 0) {
    const names = linkedPapers.slice(0, 3).map((row) => `「${row.source}」`).join('、');
    throw new Error(
      `这些题仍属于真题卷${names}${linkedPapers.length > 3 ? ' 等' : ''}，删除会让整卷缺题。` +
        '如确实要删除，请先删除对应试卷或在「地区题库」重新导入源卷。'
    );
  }
  // ids 已在 IPC 层被 Zod 限制为 ≤500 条；这里只拼占位符，值一律走绑定参数，无注入面。
  const placeholders = ids.map(() => '?').join(',');
  let deleted = 0;
  ctx.orm.transaction(() => {
    // 外键级联（PRAGMA foreign_keys=ON）自动清理：answer_records / essay_drafts / question_tags。
    // 软引用与 JSON 数组字段需手工清洗：
    // 1) notes.targetId 无外键 → 删除指向死题的笔记，并同步清理外部内容 FTS 索引
    const noteRows = ctx.orm
      .select({ id: notes.id })
      .from(notes)
      .where(and(eq(notes.targetType, 'question'), inArray(notes.targetId, ids)))
      .all();
    if (ctx.ftsAvailable) {
      for (const row of noteRows) deleteNoteFts(ctx.raw, row.id);
    }
    ctx.orm
      .delete(notes)
      .where(and(eq(notes.targetType, 'question'), inArray(notes.targetId, ids)))
      .run();
    // 1b) 申论材料高亮键（app_kv: essay:highlights:{questionId}）同样是软引用，一并清理
    deleteHighlightsForQuestions(ctx, ids);
    // 1c) 「每题最近一次作答」物化表无外键，显式清理死题行
    dropLatestOutcomes(ctx, ids);
    // 1d) 记录软墓碑：内容包/源题库重新导入时不得把用户明确删除的题带回来。
    const deletedRows = queryAll<{ externalId: string | null; fingerprint: string }>(
      ctx.raw,
      `SELECT external_id AS externalId, fingerprint FROM questions
       WHERE id IN (${placeholders})`,
      ids
    );
    rememberDeletedQuestions(ctx, deletedRows);
    // 2) 删除题目本体（先删以触发外键级联清理作答记录，后续计数重算才准确）
    deleted = ctx.orm.delete(questions).where(inArray(questions.id, ids)).run().changes;

    // 3) specialDrills.questionIds JSON 数组 → 剔除死题；题目清空的专题连带删除。
    //    关键修复（P0-2）：先用 json_each 在 SQL 侧筛出「真正含死题」的行，
    //    而不是把整张表拉到内存逐行解析。
    const affectedDrills = queryAll<{ id: string; question_ids: string }>(
      ctx.raw,
      `SELECT id, question_ids FROM special_drills
       WHERE CASE WHEN json_valid(special_drills.question_ids)
         THEN EXISTS (
           SELECT 1 FROM json_each(special_drills.question_ids) je
           WHERE je.value IN (${placeholders})
         )
         ELSE 0 END`,
      [...ids]
    );
    for (const d of affectedDrills) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(d.question_ids);
      } catch {
        continue; // 脏数据跳过，不让一行格式错误中断整个删除事务
      }
      if (!Array.isArray(parsed)) continue;
      const kept = (parsed as unknown[]).filter(
        (x): x is string => typeof x === 'string' && !idSet.has(x)
      );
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

    // 4) practice_sessions.questionIds JSON 数组 → 剔除死题并重算物化计数。
    //    关键修复（P0-2）：只对「真正含死题」的会话重算计数并 UPDATE；
    //    不含死题的历史会话完全跳过，避免 N+1 全表扫描与无差别覆写。
    const affectedSessions = queryAll<{ id: string; question_ids: string }>(
      ctx.raw,
      `SELECT id, question_ids FROM practice_sessions
       WHERE CASE WHEN json_valid(practice_sessions.question_ids)
         THEN EXISTS (
           SELECT 1 FROM json_each(practice_sessions.question_ids) je
           WHERE je.value IN (${placeholders})
         )
         ELSE 0 END`,
      [...ids]
    );
    for (const s of affectedSessions) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(s.question_ids);
      } catch {
        continue;
      }
      if (!Array.isArray(parsed)) continue;
      const kept = (parsed as unknown[]).filter(
        (x): x is string => typeof x === 'string' && !idSet.has(x)
      );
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
  return deleted;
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
  if (removeIds.length > 0) {
    // 同一套卷里只要出现两个「参与合并」的题位，合并后就会把两个题号压成一个，
    // 该卷必然缺题/题量失真。这里按 paper_id 分组数题位，而不是只比较 keep 与单条 remove。
    const involvedIds = [keepId, ...removeIds];
    const placeholders = involvedIds.map(() => '?').join(',');
    const crowdedPapers = queryAll<{ source: string; positions: number }>(
      ctx.raw,
      `SELECT p.source AS source, COUNT(*) AS positions
       FROM paper_questions pq
       JOIN papers p ON p.id = pq.paper_id
       WHERE pq.question_id IN (${placeholders})
       GROUP BY pq.paper_id
       HAVING COUNT(*) > 1`,
      involvedIds
    );
    if (crowdedPapers.length > 0) {
      const names = crowdedPapers.slice(0, 3).map((row) => `「${row.source}」`).join('、');
      throw new Error(
        `合并会让试卷${names}${crowdedPapers.length > 3 ? ' 等' : ''}的卷面题位从多个压成一个，` +
          '导致整卷缺题。请保留原题，或先删除试卷再从源题库重新导入。'
      );
    }
  }
  ctx.orm.transaction(() => {
    const records = ctx.orm
      .select()
      .from(answerRecords)
      .where(inArray(answerRecords.questionId, removeIds))
      .all();
    for (const record of records) {
      const conflictRows = ctx.orm
        .select()
        .from(answerRecords)
        .where(
          and(eq(answerRecords.sessionId, record.sessionId), eq(answerRecords.questionId, keepId))
        )
        .all();
      const conflict = conflictRows[0];
      if (conflict === undefined) {
        ctx.orm
          .update(answerRecords)
          .set({ questionId: keepId })
          .where(eq(answerRecords.id, record.id))
          .run();
        continue;
      }

      // 合并冲突：同一会话里保留题与被合并题都有记录且唯一索引只允许一条。
      // 旧实现无条件删除「被合并题」的记录——如果保留题只是浏览未作答，
      // 用户真实作答（答案/判分/错因）会被直接删掉，历史正确率与错题本随之丢失。
      // 现在按「已作答优先，其次取最近作答」选择保留的作答内容，再合并标记与用时。
      const recordAttempted =
        record.isCorrect !== null || hasAnswerValue(record.userAnswer ?? null);
      const targetAttempted =
        conflict.isCorrect !== null || hasAnswerValue(conflict.userAnswer ?? null);
      const useRecord =
        recordAttempted && (!targetAttempted || record.answeredAt > conflict.answeredAt);
      const source = useRecord ? record : conflict;
      const other = useRecord ? conflict : record;
      const lastRedoAt =
        conflict.lastRedoAt === null
          ? record.lastRedoAt
          : record.lastRedoAt === null
            ? conflict.lastRedoAt
            : Math.max(conflict.lastRedoAt, record.lastRedoAt);
      ctx.orm
        .update(answerRecords)
        .set({
          userAnswer: source.userAnswer,
          isCorrect: source.isCorrect,
          timeSpentSeconds: Math.max(conflict.timeSpentSeconds, record.timeSpentSeconds),
          errorReasonTag: source.errorReasonTag ?? other.errorReasonTag,
          markedUncertain: conflict.markedUncertain || record.markedUncertain,
          markedFavorite: conflict.markedFavorite || record.markedFavorite,
          redoCount: Math.max(conflict.redoCount, record.redoCount),
          lastRedoAt,
          answeredAt: source.answeredAt,
          gradedAt:
            source.gradedAt !== null && other.gradedAt !== null
              ? Math.max(source.gradedAt, other.gradedAt)
              : (source.gradedAt ?? other.gradedAt ?? (source.isCorrect !== null ? Date.now() : null))
        })
        .where(eq(answerRecords.id, conflict.id))
        .run();
      ctx.orm.delete(answerRecords).where(eq(answerRecords.id, record.id)).run();
    }
    ctx.orm
      .update(notes)
      .set({ targetId: keepId })
      .where(and(eq(notes.targetType, 'question'), inArray(notes.targetId, removeIds)))
      .run();
    if (removeIds.length > 0) {
      const removePlaceholders = removeIds.map(() => '?').join(',');
      const removeIdSet = new Set(removeIds);
      // 标签与申论草稿也是题目附属数据：合并时一并迁移，避免保留题丢标签、草稿被级联删除。
      for (const removeId of removeIds) {
        ctx.raw
          .prepare(
            `INSERT OR IGNORE INTO question_tags (question_id, tag_id)
             SELECT ?, tag_id FROM question_tags WHERE question_id = ?`
          )
          .run(keepId, removeId);
        ctx.raw
          .prepare('UPDATE essay_drafts SET question_id = ? WHERE question_id = ?')
          .run(keepId, removeId);
      }

      // 专题练习与会话的 question_ids 是无外键的 JSON 数组，必须同步把被合并题替换成保留题。
      const affectedDrills = queryAll<{ id: string; question_ids: string }>(
        ctx.raw,
        `SELECT id, question_ids FROM special_drills
         WHERE CASE WHEN json_valid(special_drills.question_ids)
           THEN EXISTS (
             SELECT 1 FROM json_each(special_drills.question_ids) je
             WHERE je.value IN (${removePlaceholders})
           )
           ELSE 0 END`,
        removeIds
      );
      for (const drill of affectedDrills) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(drill.question_ids);
        } catch {
          continue;
        }
        if (!Array.isArray(parsed)) continue;
        const next: string[] = [];
        for (const item of parsed) {
          if (typeof item !== 'string') continue;
          const mapped = removeIdSet.has(item) ? keepId : item;
          if (!next.includes(mapped)) next.push(mapped);
        }
        if (next.length === 0) {
          ctx.orm.delete(specialDrills).where(eq(specialDrills.id, drill.id)).run();
        } else {
          ctx.orm
            .update(specialDrills)
            .set({ questionIds: next })
            .where(eq(specialDrills.id, drill.id))
            .run();
        }
      }

      const affectedSessions = queryAll<{ id: string; question_ids: string }>(
        ctx.raw,
        `SELECT id, question_ids FROM practice_sessions
         WHERE CASE WHEN json_valid(practice_sessions.question_ids)
           THEN EXISTS (
             SELECT 1 FROM json_each(practice_sessions.question_ids) je
             WHERE je.value IN (${removePlaceholders})
           )
           ELSE 0 END`,
        removeIds
      );
      for (const session of affectedSessions) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(session.question_ids);
        } catch {
          continue;
        }
        if (!Array.isArray(parsed)) continue;
        const next: string[] = [];
        for (const item of parsed) {
          if (typeof item !== 'string') continue;
          const mapped = removeIdSet.has(item) ? keepId : item;
          if (!next.includes(mapped)) next.push(mapped);
        }
        const agg = queryOne<{ answered: number; correct: number }>(
          ctx.raw,
          `SELECT COUNT(*) AS answered, COALESCE(SUM(is_correct), 0) AS correct
           FROM answer_records WHERE session_id = ? AND ${ATTEMPTED_SQL}`,
          [session.id]
        );
        ctx.orm
          .update(practiceSessions)
          .set({
            questionIds: next,
            totalQuestions: next.length,
            answeredCount: agg?.answered ?? 0,
            correctCount: agg?.correct ?? 0
          })
          .where(eq(practiceSessions.id, session.id))
          .run();
      }
    }
    // 试卷—题目多对多：把被合并题在每套卷中的「卷面题号/章节位置」迁移到保留题，
    // 避免合并后某些试卷缺题。若同一套卷已经关联了保留题，则不能重复占位，保留原链接。
    for (const removeId of removeIds) {
      ctx.raw
        .prepare(
          `INSERT OR IGNORE INTO paper_questions (paper_id, question_id, section_index, question_number)
           SELECT paper_id, ?, section_index, question_number
           FROM paper_questions WHERE question_id = ?`
        )
        .run(keepId, removeId);
    }
    // 合并标记：保留题或任一被删题曾收藏/存疑，合并后仍保留全局状态。
    const flagRows = queryAll<{ question_id: string; marked_favorite: number; marked_uncertain: number }>(
      ctx.raw,
      `SELECT question_id, marked_favorite, marked_uncertain FROM question_latest_flags
       WHERE question_id IN (${[keepId, ...removeIds].map(() => '?').join(',')})`,
      [keepId, ...removeIds]
    );
    const keepFavorite = flagRows.some((r) => r.marked_favorite === 1);
    const keepUncertain = flagRows.some((r) => r.marked_uncertain === 1);
    if (keepFavorite) setLatestFlag(ctx, keepId, 'favorite', true);
    if (keepUncertain) setLatestFlag(ctx, keepId, 'uncertain', true);
    // P0-3：被合并删除的题同样要写软墓碑 —— 否则下次导入（skip 策略）时按 fingerprint / externalId
    // 都命不中已不存在的题，会把合并掉的重复题重新插回来（复活）。
    if (removeIds.length > 0) {
      const removedRows = queryAll<{ id: string; externalId: string | null; fingerprint: string }>(
        ctx.raw,
        `SELECT id, external_id AS externalId, fingerprint FROM questions
         WHERE id IN (${removeIds.map(() => '?').join(',')})`,
        removeIds
      );
      rememberDeletedQuestions(ctx, removedRows);
      // 被删题上的错题本逐题覆盖（kept / removed）迁到保留题：保留题已有覆盖时以保留题为准，
      // 否则取被删题里最新的一条。放在 refreshLatestOutcome 之前 —— 若保留题合并后的最近一次
      // 作答又答错了，refreshLatestOutcome 会按「答错即清覆盖」的既有口径把它清掉。
      const keepOverride = queryOne<{ state: string }>(
        ctx.raw,
        'SELECT state FROM wrong_book_overrides WHERE question_id = ?',
        [keepId]
      );
      if (keepOverride === undefined) {
        const removedOverride = queryOne<{ state: string; updated_at: number }>(
          ctx.raw,
          `SELECT state, updated_at FROM wrong_book_overrides
           WHERE question_id IN (${removeIds.map(() => '?').join(',')})
           ORDER BY updated_at DESC LIMIT 1`,
          removeIds
        );
        if (removedOverride !== undefined) {
          ctx.raw
            .prepare(
              'INSERT INTO wrong_book_overrides (question_id, state, updated_at) VALUES (?, ?, ?)'
            )
            .run(keepId, removedOverride.state, removedOverride.updated_at);
        }
      }
    }
    // 记录迁移完毕后重算保留题的最近一次作答（迁移可能带入更新的记录），并清掉被删题的物化行
    refreshLatestOutcome(ctx, keepId);
    dropLatestOutcomes(ctx, removeIds);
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
