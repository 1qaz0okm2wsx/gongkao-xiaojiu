/**
 * services/notesService.ts — 笔记系统（提示词 8）。
 * FTS5 可用时全文搜索，否则 LIKE 模糊查询。所有写操作同步 FTS 索引。
 */
import { randomUUID } from 'node:crypto';
import { and, eq, gte, inArray, like, lte, or, sql, type SQL } from 'drizzle-orm';
import type { Note, NoteSummary, PageRes, NoteTargetType } from '@shared/types';
import type { DbContext } from '@main/db/client';
import { deleteNoteFts, syncNoteFts } from '@main/db/client';
import { queryAll } from '@main/db/sql';
import { notes, type NoteRow } from '@main/db/schema';
import type { NotesListReq, SaveNoteReq } from '@main/ipc/contract';

/** FTS5 trigram 分词器支持的最短子串长度（更短的关键词走 LIKE） */
const FTS_MIN_KEYWORD_LENGTH = 3;

function rowToNote(row: NoteRow): Note {
  return {
    id: row.id,
    targetType: row.targetType,
    targetId: row.targetId ?? null,
    title: row.title,
    contentMarkdown: row.contentMarkdown,
    contentJson: row.contentJson ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

function toNoteSummary(row: NoteRow): NoteSummary {
  return {
    id: row.id,
    targetType: row.targetType,
    targetId: row.targetId ?? null,
    title: row.title,
    excerpt: row.contentMarkdown.slice(0, 120),
    updatedAt: row.updatedAt
  };
}

export function listNotes(
  ctx: DbContext,
  req: NotesListReq
): PageRes<NoteSummary> {
  const { page, pageSize, filters } = req;
  const base: SQL[] = [];
  if (filters.targetType !== undefined) {
    base.push(eq(notes.targetType, filters.targetType));
  }
  if (filters.questionId !== undefined && filters.questionId.length > 0) {
    base.push(eq(notes.targetId, filters.questionId));
  }
  // F-15：模块 / 时间筛选（规格：列表按模块 / 时间 / 关键词筛选）。
  // 模块只对挂在题目上的笔记生效（notes.target_type='question' 且题目的 module 命中）。
  if (filters.module !== undefined) {
    base.push(
      sql`EXISTS (SELECT 1 FROM questions q WHERE q.id = ${notes.targetId} AND ${notes.targetType} = 'question' AND q.module = ${filters.module})`
    );
  }
  if (filters.sinceMs !== undefined) {
    base.push(gte(notes.updatedAt, filters.sinceMs));
  }
  if (filters.untilMs !== undefined) {
    base.push(lte(notes.updatedAt, filters.untilMs));
  }

  const keyword = filters.keyword?.trim() ?? '';
  let rankOrderIds: string[] | null = null;
  let keywordFallback: SQL | undefined;
  if (keyword.length > 0) {
    const kw = `%${keyword}%`;
    const likeCond = or(like(notes.title, kw), like(notes.contentMarkdown, kw));
    // trigram 分词器只支持 ≥3 字符的子串检索；更短的关键词直接 LIKE（个人笔记量级下开销可忽略）
    if (ctx.ftsAvailable && keyword.length >= FTS_MIN_KEYWORD_LENGTH) {
      try {
        // 短语查询 = 子串匹配；关键字内的双引号按 FTS5 语法转义
        const phrase = `"${keyword.replace(/"/g, '""')}"`;
        const rows = queryAll<{ note_id: string }>(
          ctx.raw,
          `SELECT note_id FROM notes_fts WHERE notes_fts MATCH ? ORDER BY rank`,
          [phrase]
        );
        const ids = rows.map((r) => r.note_id);
        // 纯符号等无法形成 trigram 的关键字 FTS 命中为空时，回退 LIKE 兜底
        if (ids.length > 0) rankOrderIds = ids;
        else keywordFallback = likeCond;
      } catch (error) {
        // FTS 查询语法错误（如含特殊字符）时降级 LIKE
        console.warn('[notes] FTS query failed, fallback to LIKE:', error);
        keywordFallback = likeCond;
      }
    } else {
      keywordFallback = likeCond;
    }
  }

  const offset = (page - 1) * pageSize;

  // F-16：FTS 命中时保留 bm25 相关度顺序（旧实现只用 rank 取 id 集合、最终按 updated_at 排序，
  // 相关度顺序完全丢失）。先按基础条件过滤命中集合，再按 rank 顺序分页取行。
  if (rankOrderIds !== null) {
    const baseWhere = base.length > 0 ? and(...base) : undefined;
    const present = new Set<string>();
    for (let i = 0; i < rankOrderIds.length; i += 500) {
      const chunk = rankOrderIds.slice(i, i + 500);
      const rows = ctx.orm
        .select({ id: notes.id })
        .from(notes)
        .where(baseWhere !== undefined ? and(baseWhere, inArray(notes.id, chunk)) : inArray(notes.id, chunk))
        .all();
      for (const row of rows) present.add(row.id);
    }
    const rankedIds = rankOrderIds.filter((id) => present.has(id));
    const total = rankedIds.length;
    const pageIds = rankedIds.slice(offset, offset + pageSize);
    if (pageIds.length === 0) return { items: [], total, page, pageSize };
    const rows = ctx.orm.select().from(notes).where(inArray(notes.id, pageIds)).all();
    const byId = new Map(rows.map((row) => [row.id, row] as const));
    const items = pageIds
      .map((id) => byId.get(id))
      .filter((row): row is NoteRow => row !== undefined)
      .map(toNoteSummary);
    return { items, total, page, pageSize };
  }

  const conditions = [...base];
  if (keywordFallback !== undefined) conditions.push(keywordFallback);
  const where = conditions.length > 0 ? and(...conditions) : undefined;

  const countRows = ctx.orm
    .select({ count: sql<number>`count(*)` })
    .from(notes)
    .where(where)
    .all();
  const total = countRows[0]?.count ?? 0;

  const rows = ctx.orm
    .select()
    .from(notes)
    .where(where)
    .orderBy(sql`updated_at DESC`)
    .limit(pageSize)
    .offset(offset)
    .all();

  const items: NoteSummary[] = rows.map(toNoteSummary);
  return { items, total, page, pageSize };
}

export function getNote(ctx: DbContext, id: string): Note | null {
  const rows = ctx.orm.select().from(notes).where(eq(notes.id, id)).all();
  const row = rows[0];
  return row !== undefined ? rowToNote(row) : null;
}

export function saveNote(ctx: DbContext, req: SaveNoteReq): string {
  const now = Date.now();
  // F-3：空串表示「清空富文本结构」（从富文本切回 Markdown 模式保存），统一存 NULL
  const normalizedContentJson = req.contentJson === '' ? null : req.contentJson;
  // P2-57：笔记行与 FTS 索引写入必须在同一事务内（旧实现先提交笔记再单独写 FTS，
  // 中途崩溃会把笔记留在库里而 FTS 行缺失/过期，搜索永久搜不到）。
  if (req.id !== undefined) {
    const noteId = req.id;
    return ctx.raw.transaction(() => {
      const rows = ctx.orm.select().from(notes).where(eq(notes.id, noteId)).all();
      const existing = rows[0];
      if (existing === undefined) throw new Error(`笔记不存在: ${noteId}`);
      ctx.orm
        .update(notes)
        .set({
          targetType: req.targetType,
          targetId: req.targetId,
          title: req.title,
          contentMarkdown: req.contentMarkdown,
          contentJson: normalizedContentJson,
          updatedAt: now
        })
        .where(eq(notes.id, noteId))
        .run();
      if (ctx.ftsAvailable) {
        syncNoteFts(ctx.raw, noteId, req.title, req.contentMarkdown);
      }
      return noteId;
    })();
  }
  // 题目笔记一题一条：旧调用方若没带 id（重复点击保存/旧编辑器），直接更新已有笔记，
  // 不能每次插入新记录，否则错题/收藏/笔记列表会出现同一道题的多条笔记。
  if (req.targetType === 'question' && req.targetId !== undefined && req.targetId !== '') {
    const existing = ctx.raw
      .prepare(
        `SELECT id FROM notes WHERE target_type = 'question' AND target_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1`
      )
      .get(req.targetId) as { id: string } | undefined;
    if (existing !== undefined) {
      return ctx.raw.transaction(() => {
        ctx.orm
          .update(notes)
          .set({
            targetType: req.targetType,
            targetId: req.targetId,
            title: req.title,
            contentMarkdown: req.contentMarkdown,
            contentJson: normalizedContentJson,
            updatedAt: now
          })
          .where(eq(notes.id, existing.id))
          .run();
        if (ctx.ftsAvailable) {
          syncNoteFts(ctx.raw, existing.id, req.title, req.contentMarkdown);
        }
        return existing.id;
      })();
    }
  }
  const id = randomUUID();
  ctx.raw.transaction(() => {
    ctx.orm
      .insert(notes)
      .values({
        id,
        targetType: req.targetType,
        targetId: req.targetId,
        title: req.title,
        contentMarkdown: req.contentMarkdown,
        contentJson: normalizedContentJson,
        createdAt: now,
        updatedAt: now
      })
      .run();
    if (ctx.ftsAvailable) {
      syncNoteFts(ctx.raw, id, req.title, req.contentMarkdown);
    }
  })();
  return id;
}

/** P2-57：从 notes 表全量重建 FTS 索引（自愈入口；initFts 在检测到行数不一致时也会重建）。 */
export function rebuildNoteFtsIndex(ctx: DbContext): number {
  if (!ctx.ftsAvailable) return 0;
  return ctx.raw.transaction(() => {
    ctx.raw.exec('DELETE FROM notes_fts');
    ctx.raw.exec(
      `INSERT INTO notes_fts (note_id, title, content) SELECT id, title, content_markdown FROM notes`
    );
    const row = ctx.raw.prepare('SELECT COUNT(*) AS c FROM notes').get() as { c: number };
    return row.c;
  })();
}

export function deleteNotes(ctx: DbContext, ids: string[]): number {
  let deleted = 0;
  ctx.raw.transaction(() => {
    if (ctx.ftsAvailable) {
      for (const id of ids) deleteNoteFts(ctx.raw, id);
    }
    deleted = ctx.orm.delete(notes).where(inArray(notes.id, ids)).run().changes;
  })();
  return deleted;
}

/** 关联某目标的笔记摘要（题目详情侧栏用） */
export function notesForTarget(ctx: DbContext, targetType: NoteTargetType, targetId: string): NoteSummary[] {
  const rows = ctx.orm
    .select()
    .from(notes)
    .where(and(eq(notes.targetType, targetType), eq(notes.targetId, targetId)))
    .all();
  return rows.map((r) => ({
    id: r.id,
    targetType: r.targetType,
    targetId: r.targetId ?? null,
    title: r.title,
    excerpt: r.contentMarkdown.slice(0, 120),
    updatedAt: r.updatedAt
  }));
}

/* ============================== 批量导出 ============================== */

/** 全部笔记（按更新时间升序）——批量导出数据源 */
export function listAllNotes(ctx: DbContext): Note[] {
  const rows = ctx.orm.select().from(notes).orderBy(notes.updatedAt).all();
  return rows.map(rowToNote);
}

/** P2-58：YAML 标量转义（换行/冒号/井号等按需加双引号并 JSON 转义，普通标题保持可读原文）。 */
function yamlScalar(value: string): string {
  if (value === '') return '""';
  if (/[\n\r:#]/.test(value) || /^\s|\s$/.test(value) || /^[-?,[\]{}&*!|>'"%@`]/.test(value)) {
    return JSON.stringify(value);
  }
  return value;
}

/** P2-58：单篇与批量导出共用同一套 Markdown（带 YAML front-matter）格式。 */
export function noteToMarkdown(note: Note): string {
  return [
    '---',
    `title: ${yamlScalar(note.title)}`,
    `targetType: ${yamlScalar(note.targetType)}`,
    `targetId: ${yamlScalar(note.targetId ?? '')}`,
    `updatedAt: ${new Date(note.updatedAt).toISOString()}`,
    '---',
    '',
    note.contentMarkdown
  ].join('\n');
}

/**
 * 笔记打包为 zip buffer：每篇一个 .md（front-matter 记录类型/目标/更新时间）。
 * 纯函数（无 dialog/文件系统依赖），保存对话框与写盘由 handler 负责。
 */
export async function buildNotesZipBuffer(items: Note[]): Promise<Buffer> {
  const JSZip = (await import('jszip')).default;
  const zip = new JSZip();
  const used = new Map<string, number>();
  items.forEach((note, i) => {
    const safe = note.title.replace(/[\\/:*?"<>|：\s]+/g, '_').slice(0, 40) || '笔记';
    const seq = String(i + 1).padStart(2, '0');
    const seen = used.get(safe) ?? 0;
    used.set(safe, seen + 1);
    const name = seen === 0 ? `${seq}-${safe}.md` : `${seq}-${safe}-${seen + 1}.md`;
    zip.file(name, noteToMarkdown(note), { date: new Date(note.updatedAt) });
  });
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
