/**
 * services/personalDataService.ts — 把「做过/收藏/错题/笔记」镜像成 JSON 文件。
 *
 * 默认目录：Windows 桌面/gongkao-xiaojiu（可用 GONGKAO_PERSONAL_DATA_DIR 覆盖）。
 * 试卷文件严格镜像 历年试卷/题库 的目录结构：
 *   gongkao-xiaojiu/行测/<分类>/<年份>/<卷名>-<paperId>.json
 *   gongkao-xiaojiu/申论/<分类>/<年份>/<卷名>-<paperId>.json
 * 每个试卷 JSON 内含该卷每一题的作答、正确率、做过次数、笔记与收藏状态；
 * 错题/收藏另存为 错题/<行测|申论>.json、收藏/<行测|申论>.json。
 *
 * 方案 A：user-data/ 是个人数据真源，SQLite 是可重建的运行期缓存；
 * 本文件里的行测/申论/错题/收藏/笔记/练习历史是给人看的派生视图。
 */
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { app } from 'electron';
import type { DbContext } from '@main/db/client';
import { stripDataImages } from '@shared/text';
import { resolveSourceRoot } from './sourceLibraryService';
import { wrongBookScopeSql } from './analytics';

/** F-10：派生视图（给人看的 JSON）里剥离内嵌 base64 图片；数据库与 user-data 真源保持原样 */
function stripDataImagesValue(value: unknown): unknown {
  if (typeof value === 'string') return stripDataImages(value);
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === 'string' ? stripDataImages(item) : item));
  }
  return value;
}

interface PersonalCatalogEntry {
  subject: 'xingce' | 'shenlun';
  paperId: number;
  source: string;
  folder: string;
  category?: string | undefined;
  subCategory?: string | undefined;
  year: number;
}

interface CatalogCache {
  stamp: string;
  byId: Map<string, PersonalCatalogEntry>;
  bySource: Map<string, PersonalCatalogEntry>;
}

let catalogCache: CatalogCache | null = null;

function safeSegment(value: string): string {
  return String(value).replace(/[\\/:*?"<>|\r\n]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 120);
}

/** 个人数据根目录：默认桌面/gongkao-xiaojiu。 */
export function resolvePersonalDataRoot(): string {
  const override = process.env['GONGKAO_PERSONAL_DATA_DIR'];
  if (override !== undefined && override.trim() !== '') {
    const root = path.resolve(override.trim());
    mkdirSync(root, { recursive: true });
    return root;
  }
  const candidates: string[] = [];
  try {
    candidates.push(path.join(app.getPath('desktop'), 'gongkao-xiaojiu'));
    candidates.push(path.join(app.getPath('documents'), 'gongkao-xiaojiu'));
    candidates.push(path.join(app.getPath('userData'), 'gongkao-xiaojiu'));
  } catch {
    // Node 测试环境
  }
  candidates.push(path.join(process.cwd(), '.cache', 'personal-data', 'gongkao-xiaojiu'));
  let lastError: unknown = null;
  for (const root of candidates) {
    try {
      mkdirSync(root, { recursive: true });
      return root;
    } catch (error) {
      lastError = error;
      console.warn(`[personal] 无法创建个人数据目录 ${root}:`, error);
    }
  }
  throw lastError instanceof Error ? lastError : new Error('无法创建个人数据目录');
}

/**
 * 安装/启动时在桌面创建个人数据目录与固定子目录：
 * 行测/申论（试卷 JSON）、错题、收藏、笔记、练习历史。
 * 只有目录不存在时才创建，不覆盖用户已有文件。
 */
export function ensurePersonalDataLayout(): string {
  const root = resolvePersonalDataRoot();
  for (const dir of ['行测', '申论', '错题', '收藏', '笔记', '练习历史', 'user-data']) {
    mkdirSync(path.join(root, dir), { recursive: true });
  }
  const readme = path.join(root, '个人数据说明.txt');
  const readmeText = [
    '公考小究 · 个人数据目录',
    '',
    '本目录保存你的做题记录、错题、收藏、笔记与练习历史（全部为 JSON / 文本文件，可直接备份）。',
    '',
    '目录结构：',
    '  行测/<考试分类>/<年份>/<卷名>-<paperId>.json   每套行测试卷的作答、笔记与收藏状态',
    '  申论/<考试分类>/<年份>/<卷名>-<paperId>.json   每套申论试卷的作答、笔记与收藏状态',
    '  错题/行测.json、错题/申论.json                 当前仍为错题的题目',
    '  收藏/行测.json、收藏/申论.json                 当前收藏的题目',
    '  笔记/行测.json、笔记/申论.json                 每道题的笔记（一题一条）',
    '  练习历史/行测.json、练习历史/申论.json         练习场次与逐题作答记录',
    '',
    'user-data/ 是个人数据的权威源（schema v10）：练习会话、逐题作答、笔记、收藏/存疑、',
    '学习目标、申论草稿、专题、统计快照与设置；上面的行测/申论/错题/收藏/笔记/练习历史',
    '是给人看的派生视图，可由 user-data 和源题库重建。',
    '',
    '删除应用不会删除本目录；换电脑时把整个 gongkao-xiaojiu 文件夹复制到新电脑桌面即可保留个人数据。',
    ''
  ].join('\r\n');
  if (!existsSync(readme) || !readFileSync(readme, 'utf8').includes('user-data/')) {
    writeFileSync(readme, readmeText, 'utf8');
  }
  return root;
}

function catalogFiles(ctx: DbContext): Array<{ subject: 'xingce' | 'shenlun'; file: string }> {
  const files: Array<{ subject: 'xingce' | 'shenlun'; file: string }> = [];
  let xingceRoot: string | null = null;
  try {
    xingceRoot = resolveSourceRoot(ctx);
  } catch {
    xingceRoot = null;
  }
  if (xingceRoot !== null) {
    files.push({ subject: 'xingce', file: path.join(xingceRoot, 'catalog.json') });
    files.push({
      subject: 'shenlun',
      file: path.join(path.dirname(xingceRoot), '申论', 'catalog.json')
    });
  }
  const candidates: Array<{ subject: 'xingce' | 'shenlun'; file: string }> = [];
  try {
    candidates.push(
      { subject: 'xingce', file: path.join(app.getAppPath(), '历年试卷', '题库', '行测', 'catalog.json') },
      { subject: 'shenlun', file: path.join(app.getAppPath(), '历年试卷', '题库', '申论', 'catalog.json') }
    );
  } catch {
    // Node 测试环境
  }
  candidates.push(
    { subject: 'xingce', file: path.join(process.cwd(), '历年试卷', '题库', '行测', 'catalog.json') },
    { subject: 'shenlun', file: path.join(process.cwd(), '历年试卷', '题库', '申论', 'catalog.json') },
    { subject: 'xingce', file: path.join(process.cwd(), 'gongkao-app', '历年试卷', '题库', '行测', 'catalog.json') },
    { subject: 'shenlun', file: path.join(process.cwd(), 'gongkao-app', '历年试卷', '题库', '申论', 'catalog.json') }
  );
  for (const candidate of candidates) {
    if (!files.some((row) => row.subject === candidate.subject) && existsSync(candidate.file)) {
      files.push(candidate);
    }
  }
  return files.filter((row) => existsSync(row.file));
}

function loadCatalog(ctx: DbContext): CatalogCache {
  const files = catalogFiles(ctx);
  const stamp = files
    .map((row) => {
      try {
        const st = statSync(row.file);
        return `${row.file}:${st.size}:${st.mtimeMs}`;
      } catch {
        return `${row.file}:0`;
      }
    })
    .join('|');
  if (catalogCache !== null && catalogCache.stamp === stamp) return catalogCache;
  const byId = new Map<string, PersonalCatalogEntry>();
  const bySource = new Map<string, PersonalCatalogEntry>();
  for (const { subject, file } of files) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as {
        papers?: Array<Record<string, unknown>>;
      };
      for (const paper of parsed.papers ?? []) {
        const paperId = Number(paper['paperId']);
        const source = typeof paper['source'] === 'string' ? paper['source'] : '';
        if (!Number.isFinite(paperId) || source === '') continue;
        const entry: PersonalCatalogEntry = {
          subject,
          paperId,
          source,
          folder: typeof paper['folder'] === 'string' ? paper['folder'] : '',
          category: typeof paper['category'] === 'string' ? paper['category'] : undefined,
          subCategory: typeof paper['subCategory'] === 'string' ? paper['subCategory'] : undefined,
          year: Number(paper['year'] ?? 0) || 0
        };
        byId.set(`${subject}:${paperId}`, entry);
        bySource.set(`${subject}:${source}`, entry);
        bySource.set(source, entry);
      }
    } catch (error) {
      console.warn('[personal] catalog unreadable:', file, error);
    }
  }
  catalogCache = { stamp, byId, bySource };
  return catalogCache;
}

function catalogEntryFor(
  ctx: DbContext,
  paperDbId: string,
  paperSource: string
): PersonalCatalogEntry | null {
  const cache = loadCatalog(ctx);
  const prefix = /^fenbi-(xingce|shenlun)-(\d+)$/.exec(paperDbId);
  if (prefix !== null) {
    const hit = cache.byId.get(`${prefix[1]}:${Number(prefix[2])}`);
    if (hit !== undefined) return hit;
  }
  return cache.bySource.get(paperSource) ?? null;
}

function parseJsonColumn<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value !== 'string') return value as T;
  try {
    return JSON.parse(value) as T;
  } catch {
    return value as unknown as T;
  }
}

interface PaperRow {
  id: string;
  source: string;
  year: number | null;
  region: string;
  exam_type: string;
  variant: string;
  difficulty: number;
  question_count: number;
  chapters: string | null;
}

interface PaperQuestionRow {
  question_id: string;
  external_id: string | null;
  type: string;
  stem: string;
  module: string;
  sub_module: string;
  correct_answer: string;
  explanation: string;
  number: number;
}

interface AnswerRow {
  question_id: string;
  user_answer: string | null;
  is_correct: number | null;
  answered_at: number;
}

function safeFolder(folder: string): string {
  return folder
    .split(/[\\/]+/)
    .filter((segment) => segment !== '' && segment !== '.' && segment !== '..')
    .map(safeSegment)
    .join(path.sep);
}

function personalPaperFile(
  root: string,
  entry: PersonalCatalogEntry | null,
  paper: PaperRow
): string {
  const subjectDir = entry?.subject === 'shenlun' || /申论/.test(paper.source) ? '申论' : '行测';
  const folder = safeFolder(entry?.folder ?? '');
  const source = entry?.source ?? paper.source;
  const numeric = /(\d+)$/.exec(paper.id)?.[1] ?? safeSegment(paper.id);
  const file = path.join(root, subjectDir, folder, `${safeSegment(source)}-${numeric}.json`);
  const resolved = path.resolve(file);
  if (!resolved.startsWith(path.resolve(root) + path.sep)) {
    throw new Error('个人数据路径越界，已拒绝写入');
  }
  return file;
}

function writeJsonAtomic(file: string, data: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  const bytes = Buffer.from(JSON.stringify(data, null, 1) + '\n', 'utf8');
  try {
    const fd = openSync(tmp, 'wx');
    try {
      writeSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    let renamed = false;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        renameSync(tmp, file);
        renamed = true;
        break;
      } catch {
        // P2-22：Windows 杀毒/索引器偶发占用目标文件 —— 先短间隔重试 rename
        // （原子替换、旧文件保留到成功那一刻），多次仍失败才退化 copyFileSync。
        if (attempt < 19) {
          try {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
          } catch {
            // ignore
          }
        }
      }
    }
    if (!renamed) {
      copyFileSync(tmp, file);
      unlinkSync(tmp);
    }
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw error;
  }
}

/** 把一套试卷的作答/统计/笔记写成个人数据 JSON；返回文件路径。 */
export function syncPersonalPaper(ctx: DbContext, paperDbId: string): string | null {
  const paper = ctx.raw
    .prepare(
      `SELECT id, source, year, region, exam_type, variant, difficulty, question_count, chapters
       FROM papers WHERE id = ?`
    )
    .get(paperDbId) as PaperRow | undefined;
  if (paper === undefined) return null;
  const entry = catalogEntryFor(ctx, paper.id, paper.source);
  const questionRows = ctx.raw
    .prepare(
      `SELECT q.id AS question_id, q.external_id, q.type, q.stem, q.module, q.sub_module,
              q.correct_answer, q.explanation, pq.question_number AS number
       FROM paper_questions pq JOIN questions q ON q.id = pq.question_id
       WHERE pq.paper_id = ?
       ORDER BY pq.section_index, pq.question_number`
    )
    .all(paper.id) as PaperQuestionRow[];
  const questionIds = questionRows.map((row) => row.question_id);
  const answerRows: AnswerRow[] =
    questionIds.length === 0
      ? []
      : (ctx.raw
          .prepare(
            `SELECT question_id, user_answer, is_correct, answered_at
             FROM answer_records WHERE question_id IN (${questionIds.map(() => '?').join(',')})
             ORDER BY answered_at ASC`
          )
          .all(...questionIds) as AnswerRow[]);
  const answersByQuestion = new Map<string, AnswerRow[]>();
  for (const row of answerRows) {
    const list = answersByQuestion.get(row.question_id) ?? [];
    list.push(row);
    answersByQuestion.set(row.question_id, list);
  }
  const favoriteRows: Array<{ question_id: string; marked_favorite: number }> =
    questionIds.length === 0
      ? []
      : (ctx.raw
          .prepare(
            `SELECT question_id, marked_favorite FROM question_latest_flags
             WHERE question_id IN (${questionIds.map(() => '?').join(',')})`
          )
          .all(...questionIds) as Array<{ question_id: string; marked_favorite: number }>);
  const favoriteSet = new Set(
    favoriteRows.filter((row) => row.marked_favorite === 1).map((row) => row.question_id)
  );
  const noteRows: Array<{ target_id: string; content_markdown: string }> =
    questionIds.length === 0
      ? []
      : (ctx.raw
          .prepare(
            `SELECT target_id, content_markdown FROM notes
             WHERE target_type = 'question' AND target_id IN (${questionIds.map(() => '?').join(',')})
             ORDER BY updated_at ASC`
          )
          .all(...questionIds) as Array<{ target_id: string; content_markdown: string }>);
  const notesByQuestion = new Map<string, string>();
  for (const row of noteRows) {
    if (row.content_markdown.trim() !== '') notesByQuestion.set(row.target_id, row.content_markdown);
  }

  const sessionStats = ctx.raw
    .prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN finished_at IS NOT NULL THEN 1 ELSE 0 END) AS finished,
              MAX(started_at) AS lastAt
       FROM practice_sessions
       WHERE study_mode = 0 AND json_extract(paper_config, '$.config.source') = ?`
    )
    .get(paper.source) as { total: number; finished: number | null; lastAt: number | null };

  const questions = questionRows.map((row) => {
    const records = answersByQuestion.get(row.question_id) ?? [];
    const attempted = records.filter((record) => record.user_answer !== null);
    // 浏览-only 记录不能顶掉真实作答；latest 必须取「有答案」的最后一条。
    const latest = attempted[attempted.length - 1];
    return {
      number: row.number,
      questionId: row.question_id,
      externalId: row.external_id,
      module: row.module,
      subModule: row.sub_module,
      type: row.type,
      stem: stripDataImages(row.stem),
      correctAnswer: stripDataImagesValue(parseJsonColumn(row.correct_answer, '')),
      explanation: stripDataImages(row.explanation),
      userAnswer: latest === undefined ? null : parseJsonColumn(latest.user_answer, null),
      isCorrect: latest === undefined || latest.is_correct === null ? null : latest.is_correct === 1,
      attemptCount: attempted.length,
      wrongCount: records.filter((record) => record.is_correct === 0).length,
      lastAnsweredAt: latest?.answered_at ?? null,
      favorite: favoriteSet.has(row.question_id),
      note: notesByQuestion.get(row.question_id) ?? ''
    };
  });

  const data = {
    format: 'gongkao-personal-paper',
    version: 1,
    savedAt: new Date().toISOString(),
    subject: entry?.subject === 'shenlun' || /申论/.test(paper.source) ? 'shenlun' : 'xingce',
    paper: {
      id: paper.id,
      paperId: Number(/(\d+)$/.exec(paper.id)?.[1] ?? 0),
      source: paper.source,
      category: entry?.category ?? null,
      subCategory: entry?.subCategory ?? null,
      year: paper.year,
      folder: entry?.folder ?? '',
      questionCount: paper.question_count,
      difficulty: paper.difficulty
    },
    attempts: {
      total: sessionStats.total ?? 0,
      finished: sessionStats.finished ?? 0,
      lastSessionAt: sessionStats.lastAt
    },
    questions
  };
  const file = personalPaperFile(resolvePersonalDataRoot(), entry, paper);
  writeJsonAtomic(file, data);
  return file;
}

/** 找到某个 session 对应的试卷并同步；非整卷会话返回 null。 */
export function syncPersonalForSession(ctx: DbContext, sessionId: string): string | null {
  const row = ctx.raw
    .prepare(
      `SELECT json_extract(paper_config, '$.config.source') AS source,
              json_extract(paper_config, '$.config.paperId') AS paperId
       FROM practice_sessions WHERE id = ?`
    )
    .get(sessionId) as { source: string | null; paperId: string | null } | undefined;
  if (row === undefined) return null;
  let paperDbId = typeof row.paperId === 'string' ? row.paperId : null;
  if (paperDbId === null && typeof row.source === 'string' && row.source !== '') {
    const hit = ctx.raw.prepare('SELECT id FROM papers WHERE source = ?').get(row.source) as
      | { id: string }
      | undefined;
    paperDbId = hit?.id ?? null;
  }
  if (paperDbId === null) return null;
  // 智能组卷生成的隐藏试卷不镜像到桌面个人数据目录。
  if (paperDbId.startsWith('fenbi-compose-')) return null;
  return syncPersonalPaper(ctx, paperDbId);
}

interface CollectionsItem {
  questionId: string;
  externalId: string | null;
  paperId: string | null;
  paperSource: string | null;
  module: string;
  subModule: string;
  type: string;
  stem: string;
  correctAnswer: unknown;
  explanation: string;
  attemptCount: number;
  wrongCount: number;
  lastAnsweredAt: number | null;
  isCorrect: boolean | null;
  markedAt: number | null;
}

/** 重建 错题/收藏 JSON（按 行测/申论 分文件）。 */
export function syncQuestionCollections(ctx: DbContext): void {
  const root = resolvePersonalDataRoot();
  const subjects: Array<{ dir: '行测' | '申论'; moduleLike: string }> = [
    { dir: '行测', moduleLike: "q.module NOT LIKE 'shenlun_%'" },
    { dir: '申论', moduleLike: "q.module LIKE 'shenlun_%'" }
  ];
  for (const subject of subjects) {
    const wrongRows = ctx.raw
      .prepare(
        `SELECT q.id AS questionId, q.external_id AS externalId, q.module, q.sub_module AS subModule,
                q.type, q.stem, q.correct_answer AS correctAnswer, q.explanation,
                lo.is_correct AS isCorrect, lo.answered_at AS lastAnsweredAt,
                (SELECT p.id FROM paper_questions pq JOIN papers p ON p.id = pq.paper_id
                  WHERE pq.question_id = q.id LIMIT 1) AS paperId,
                (SELECT p.source FROM paper_questions pq JOIN papers p ON p.id = pq.paper_id
                  WHERE pq.question_id = q.id LIMIT 1) AS paperSource,
                (SELECT COUNT(*) FROM answer_records ar
                  WHERE ar.question_id = q.id AND ar.user_answer IS NOT NULL) AS attemptCount,
                (SELECT COUNT(*) FROM answer_records ar
                  WHERE ar.question_id = q.id AND ar.is_correct = 0) AS wrongCount
         FROM questions q LEFT JOIN question_latest_outcome lo ON lo.question_id = q.id
         WHERE ${wrongBookScopeSql('q')} AND ${subject.moduleLike}
         ORDER BY lo.answered_at DESC`
      )
      .all() as Array<Record<string, unknown>>;
    const favoriteRows = ctx.raw
      .prepare(
        `SELECT q.id AS questionId, q.external_id AS externalId, q.module, q.sub_module AS subModule,
                q.type, q.stem, q.correct_answer AS correctAnswer, q.explanation,
                lo.is_correct AS isCorrect, lo.answered_at AS lastAnsweredAt,
                qf.favorite_at AS markedAt,
                (SELECT p.id FROM paper_questions pq JOIN papers p ON p.id = pq.paper_id
                  WHERE pq.question_id = q.id LIMIT 1) AS paperId,
                (SELECT p.source FROM paper_questions pq JOIN papers p ON p.id = pq.paper_id
                  WHERE pq.question_id = q.id LIMIT 1) AS paperSource,
                (SELECT COUNT(*) FROM answer_records ar
                  WHERE ar.question_id = q.id AND ar.user_answer IS NOT NULL) AS attemptCount,
                (SELECT COUNT(*) FROM answer_records ar
                  WHERE ar.question_id = q.id AND ar.is_correct = 0) AS wrongCount
         FROM question_latest_flags qf JOIN questions q ON q.id = qf.question_id
         LEFT JOIN question_latest_outcome lo ON lo.question_id = q.id
         WHERE qf.marked_favorite = 1 AND ${subject.moduleLike}
         ORDER BY qf.favorite_at DESC`
      )
      .all() as Array<Record<string, unknown>>;

    const mapRows = (rows: Array<Record<string, unknown>>, marked: boolean): CollectionsItem[] =>
      rows.map((row) => ({
        questionId: String(row['questionId']),
        externalId: row['externalId'] === null ? null : String(row['externalId']),
        paperId: row['paperId'] === null ? null : String(row['paperId']),
        paperSource: row['paperSource'] === null ? null : String(row['paperSource']),
        module: String(row['module']),
        subModule: String(row['subModule'] ?? ''),
        type: String(row['type']),
        stem: stripDataImages(String(row['stem'])),
        correctAnswer: stripDataImagesValue(parseJsonColumn(row['correctAnswer'], '')),
        explanation: stripDataImages(String(row['explanation'] ?? '')),
        attemptCount: Number(row['attemptCount'] ?? 0),
        wrongCount: Number(row['wrongCount'] ?? 0),
        lastAnsweredAt: row['lastAnsweredAt'] === null ? null : Number(row['lastAnsweredAt']),
        isCorrect: row['isCorrect'] === null ? null : Number(row['isCorrect']) === 1,
        markedAt: marked ? (row['markedAt'] === null ? null : Number(row['markedAt'])) : null
      }));

    const write = (kind: 'wrong' | 'favorite', items: CollectionsItem[]): void => {
      const dir = kind === 'wrong' ? '错题' : '收藏';
      const file = path.join(root, dir, `${subject.dir}.json`);
      writeJsonAtomic(file, {
        format: 'gongkao-personal-collection',
        version: 1,
        kind,
        subject: subject.dir,
        updatedAt: new Date().toISOString(),
        count: items.length,
        items
      });
    };
    write('wrong', mapRows(wrongRows, false));
    write('favorite', mapRows(favoriteRows, true));

    const noteRows = ctx.raw
      .prepare(
        `SELECT n.id AS noteId, n.content_markdown AS content, n.updated_at AS updatedAt,
                q.id AS questionId, q.external_id AS externalId, q.module, q.sub_module AS subModule,
                q.type, q.stem, q.correct_answer AS correctAnswer, q.explanation,
                (SELECT p.id FROM paper_questions pq JOIN papers p ON p.id = pq.paper_id
                  WHERE pq.question_id = q.id LIMIT 1) AS paperId,
                (SELECT p.source FROM paper_questions pq JOIN papers p ON p.id = pq.paper_id
                  WHERE pq.question_id = q.id LIMIT 1) AS paperSource
         FROM notes n JOIN questions q ON q.id = n.target_id
         WHERE n.target_type = 'question' AND trim(n.content_markdown) <> '' AND ${subject.moduleLike}
           AND n.updated_at = (
             SELECT MAX(n2.updated_at) FROM notes n2
             WHERE n2.target_type = 'question' AND n2.target_id = n.target_id
           )
         ORDER BY n.updated_at DESC`
      )
      .all() as Array<Record<string, unknown>>;
    const noteFile = path.join(root, '笔记', `${subject.dir}.json`);
    writeJsonAtomic(noteFile, {
      format: 'gongkao-personal-notes',
      version: 1,
      subject: subject.dir,
      updatedAt: new Date().toISOString(),
      count: noteRows.length,
      items: noteRows.map((row) => ({
        noteId: String(row['noteId']),
        questionId: String(row['questionId']),
        externalId: row['externalId'] === null ? null : String(row['externalId']),
        paperId: row['paperId'] === null ? null : String(row['paperId']),
        paperSource: row['paperSource'] === null ? null : String(row['paperSource']),
        module: String(row['module']),
        subModule: String(row['subModule'] ?? ''),
        type: String(row['type']),
        stem: stripDataImages(String(row['stem'])),
        correctAnswer: stripDataImagesValue(parseJsonColumn(row['correctAnswer'], '')),
        explanation: stripDataImages(String(row['explanation'] ?? '')),
        content: String(row['content'] ?? ''),
        updatedAt: Number(row['updatedAt'] ?? 0)
      }))
    });
  }
}

const paperTimers = new Map<string, NodeJS.Timeout>();
const collectionTimer: { timer: NodeJS.Timeout | null } = { timer: null };
const historyTimer: { timer: NodeJS.Timeout | null } = { timer: null };

/** 交卷/删除后异步重建练习历史，避免把全量历史扫描卡在交卷 IPC 上。 */
export function scheduleHistorySync(ctx: DbContext): void {
  if (historyTimer.timer !== null) clearTimeout(historyTimer.timer);
  historyTimer.timer = setTimeout(() => {
    historyTimer.timer = null;
    try {
      syncPracticeHistory(ctx);
    } catch (error) {
      console.warn('[personal] history sync failed:', error);
    }
  }, 400);
  historyTimer.timer.unref();
}

interface HistoryQuestionRow {
  sessionId: string;
  questionId: string;
  externalId: string | null;
  module: string;
  subModule: string;
  type: string;
  stem: string;
  userAnswer: string | null;
  isCorrect: number | null;
  answeredAt: number;
}

interface HistorySessionRow {
  id: string;
  mode: string;
  title: string;
  started_at: number;
  finished_at: number | null;
  total_questions: number;
  answered_count: number;
  correct_count: number;
  total_time_seconds: number;
  study_mode: number;
  paper_config: string | null;
}

/** 练习历史 JSON：每场练习的场次信息 + 逐题作答记录，按行测/申论分文件。 */
export function syncPracticeHistory(ctx: DbContext): void {
  const root = resolvePersonalDataRoot();
  const sessions = ctx.raw
    .prepare(
      `SELECT id, mode, title, started_at, finished_at, total_questions, answered_count,
              correct_count, total_time_seconds, study_mode, paper_config
       FROM practice_sessions
       WHERE answered_count > 0 OR study_mode = 1
       ORDER BY started_at ASC`
    )
    .all() as HistorySessionRow[];
  const answers = ctx.raw
    .prepare(
      `SELECT ar.session_id AS sessionId, ar.question_id AS questionId,
              q.external_id AS externalId, q.module, q.sub_module AS subModule,
              q.type, q.stem, ar.user_answer AS userAnswer, ar.is_correct AS isCorrect,
              ar.answered_at AS answeredAt
       FROM answer_records ar JOIN questions q ON q.id = ar.question_id
       ORDER BY ar.answered_at ASC`
    )
    .all() as HistoryQuestionRow[];
  const bySession = new Map<string, HistoryQuestionRow[]>();
  for (const row of answers) {
    const list = bySession.get(row.sessionId) ?? [];
    list.push(row);
    bySession.set(row.sessionId, list);
  }
  const grouped: Record<'行测' | '申论', Array<Record<string, unknown>>> = {
    行测: [],
    申论: []
  };
  for (const session of sessions) {
    let paperSource = '';
    let paperId: string | null = null;
    if (session.paper_config !== null) {
      try {
        const config = JSON.parse(session.paper_config) as {
          config?: { source?: unknown; paperId?: unknown };
        };
        paperSource = typeof config.config?.source === 'string' ? config.config.source : '';
        paperId = typeof config.config?.paperId === 'string' ? config.config.paperId : null;
      } catch {
        // 损坏的 paper_config 不影响历史文件生成
      }
    }
    const questions = bySession.get(session.id) ?? [];
    const subject: '行测' | '申论' =
      /申论/.test(paperSource) || questions.some((q) => q.module.startsWith('shenlun_'))
        ? '申论'
        : '行测';
    grouped[subject].push({
      sessionId: session.id,
      title: session.title,
      mode: session.mode,
      studyMode: session.study_mode === 1,
      paperId,
      paperSource,
      startedAt: session.started_at,
      finishedAt: session.finished_at,
      totalQuestions: session.total_questions,
      answeredCount: session.answered_count,
      correctCount: session.correct_count,
      totalTimeSeconds: session.total_time_seconds,
      questions: questions.map((q) => ({
        questionId: q.questionId,
        externalId: q.externalId,
        module: q.module,
        subModule: q.subModule,
        type: q.type,
        stem: stripDataImages(q.stem),
        userAnswer: parseJsonColumn(q.userAnswer, null),
        isCorrect: q.isCorrect === null ? null : q.isCorrect === 1,
        answeredAt: q.answeredAt
      }))
    });
  }
  for (const [subject, items] of Object.entries(grouped) as Array<
    ['行测' | '申论', Array<Record<string, unknown>>]
  >) {
    writeJsonAtomic(path.join(root, '练习历史', `${subject}.json`), {
      format: 'gongkao-personal-history',
      version: 1,
      subject,
      updatedAt: new Date().toISOString(),
      count: items.length,
      sessions: items
    });
  }
}

/** 作答/交卷/收藏变化后调用：稍后统一落盘，避免每题都同步写大盘 JSON。 */
export function schedulePersonalSync(ctx: DbContext, sessionId?: string): void {
  if (collectionTimer.timer !== null) clearTimeout(collectionTimer.timer);
  collectionTimer.timer = setTimeout(() => {
    collectionTimer.timer = null;
    try {
      syncQuestionCollections(ctx);
    } catch (error) {
      console.warn('[personal] collections sync failed:', error);
    }
  }, 400);
  collectionTimer.timer.unref();
  if (sessionId === undefined) return;
  const previous = paperTimers.get(sessionId);
  if (previous !== undefined) clearTimeout(previous);
  const timer = setTimeout(() => {
    paperTimers.delete(sessionId);
    try {
      syncPersonalForSession(ctx, sessionId);
    } catch (error) {
      console.warn('[personal] paper sync failed:', error);
    }
  }, 300);
  timer.unref();
  paperTimers.set(sessionId, timer);
}