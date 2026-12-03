/**
 * services/notesService.ts — 笔记系统（提示词 8）。
 * FTS5 可用时全文搜索，否则 LIKE 模糊查询。所有写操作同步 FTS 索引。
 */
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, like, or, sql } from 'drizzle-orm';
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

export function listNotes(
  ctx: DbContext,
  req: NotesListReq
): PageRes<NoteSummary> {
  const { page, pageSize, filters } = req;
  const conditions = [];
  if (filters.targetType !== undefined) {
    conditions.push(eq(notes.targetType, filters.targetType));
  }
  if (filters.questionId !== undefined && filters.questionId.length > 0) {
    conditions.push(eq(notes.targetId, filters.questionId));
  }

  const keyword = filters.keyword?.trim() ?? '';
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
        conditions.push(ids.length > 0 ? inArray(notes.id, ids) : likeCond);
      } catch (error) {
        // FTS 查询语法错误（如含特殊字符）时降级 LIKE
        console.warn('[notes] FTS query failed, fallback to LIKE:', error);
        conditions.push(likeCond);
      }
    } else {
      conditions.push(likeCond);
    }
  }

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
    .offset((page - 1) * pageSize)
    .all();

  const items: NoteSummary[] = rows.map((r) => ({
    id: r.id,
    targetType: r.targetType,
    targetId: r.targetId ?? null,
    title: r.title,
    excerpt: r.contentMarkdown.slice(0, 120),
    updatedAt: r.updatedAt
  }));
  return { items, total, page, pageSize };
}

export function getNote(ctx: DbContext, id: string): Note | null {
  const rows = ctx.orm.select().from(notes).where(eq(notes.id, id)).all();
  const row = rows[0];
  return row !== undefined ? rowToNote(row) : null;
}

export function saveNote(ctx: DbContext, req: SaveNoteReq): string {
  const now = Date.now();
  if (req.id !== undefined) {
    const rows = ctx.orm.select().from(notes).where(eq(notes.id, req.id)).all();
    const existing = rows[0];
    if (existing === undefined) throw new Error(`笔记不存在: ${req.id}`);
    ctx.orm
      .update(notes)
      .set({
        targetType: req.targetType,
        targetId: req.targetId,
        title: req.title,
        contentMarkdown: req.contentMarkdown,
        contentJson: req.contentJson,
        updatedAt: now
      })
      .where(eq(notes.id, req.id))
      .run();
    if (ctx.ftsAvailable) {
      syncNoteFts(ctx.raw, req.id, req.title, req.contentMarkdown);
    }
    return req.id;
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
      ctx.orm
        .update(notes)
        .set({
          targetType: req.targetType,
          targetId: req.targetId,
          title: req.title,
          contentMarkdown: req.contentMarkdown,
          contentJson: req.contentJson,
          updatedAt: now
        })
        .where(eq(notes.id, existing.id))
        .run();
      if (ctx.ftsAvailable) {
        syncNoteFts(ctx.raw, existing.id, req.title, req.contentMarkdown);
      }
      return existing.id;
    }
  }
  const id = randomUUID();
  ctx.orm
    .insert(notes)
    .values({
      id,
      targetType: req.targetType,
      targetId: req.targetId,
      title: req.title,
      contentMarkdown: req.contentMarkdown,
      contentJson: req.contentJson,
      createdAt: now,
      updatedAt: now
    })
    .run();
  if (ctx.ftsAvailable) {
    syncNoteFts(ctx.raw, id, req.title, req.contentMarkdown);
  }
  return id;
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
    const md = [
      '---',
      `title: ${note.title}`,
      `targetType: ${note.targetType}`,
      `targetId: ${note.targetId ?? ''}`,
      `updatedAt: ${new Date(note.updatedAt).toISOString()}`,
      '---',
      '',
      note.contentMarkdown
    ].join('\n');
    zip.file(name, md, { date: new Date(note.updatedAt) });
  });
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
