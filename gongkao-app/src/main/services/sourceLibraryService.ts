/**
 * services/sourceLibraryService.ts — 项目内源题库（历年试卷/题库/ 下的真实粉笔 JSON/PDF）。
 *
 * 职责：
 * 1. 识别源题库根目录（环境变量 / 用户设置 / 开发态 appPath / cwd）；
 * 2. 读取 catalog.json，展示 765 套源卷与「已入库 / 可导入 / 源文件缺失」真实状态；
 * 3. 按需把某一套（或一批）源卷转换成 QuestionImportDto 并写入数据库，保持卷面题号与章节；
 * 4. 建立「粉笔题目 id -> 源 JSON」索引，按题目唯一 id 回源校验 / 修复；
 * 5. 修复全过程写入 question_repair_logs，源里也没有时明确 unresolved，不猜测、不补造。
 *
 * 数据原则：
 * - 题干/选项/答案/解析全部来自源 JSON，不生成、不补写；
 * - 图片下载到 历年试卷/题库/.build/assets 并以 data URI 内嵌，保证离线可用；
 * - 导入失败按套卷汇总，单套失败不影响其他套卷；失败原因直接展示中文。
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { eq, inArray } from 'drizzle-orm';
import { app } from 'electron';
import type {
  PaperChapter,
  QuestionImportDto,
  QuestionRepairInfo,
  SourceAuditResult,
  SourceImportFailure,
  SourceImportProgress,
  SourceImportResult,
  SourceLibraryGroup,
  SourceLibraryOverview,
  SourceLibraryPaper,
  SourcePaperStatus
} from '@shared/types';
import type { DbContext } from '@main/db/client';
import { paperQuestions, papers, questions } from '@main/db/schema';
import { listBundledPackDirs } from './contentPackService';
import { computeDtoFingerprint } from './fingerprint';
import { countQuestionImages } from './imageStats';
import { executeImport } from './importer';

/* ============================== 源目录 ============================== */

const ROOT_KEY = 'source.library.root';
const INDEX_TIME_KEY = 'source.index.builtAt';
const INDEX_COMPLETE_KEY = 'source.index.complete';

interface CatalogPaper {
  paperId: number;
  rawName: string;
  year: number;
  group: string;
  region: string;
  variant: string;
  difficulty: number;
  source: string;
  questionCount: number;
  chapters: PaperChapter[];
  questionIds: number[];
  folder: string;
  pdfFile: string;
}

interface SourceCatalog {
  papers: CatalogPaper[];
}

export function sourcePaperDbId(paperId: number): string {
  return `fenbi-xingce-${paperId}`;
}

function readKv(ctx: DbContext, key: string): string | null {
  const row = ctx.raw.prepare('SELECT value FROM app_kv WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

function writeKv(ctx: DbContext, key: string, value: string): void {
  ctx.raw
    .prepare('INSERT OR REPLACE INTO app_kv (key, value, updated_at) VALUES (?, ?, ?)')
    .run(key, value, Date.now());
}

function isValidSourceRoot(root: string): boolean {
  return existsSync(path.join(root, 'catalog.json'));
}

/**
 * 兼容两种目录布局：
 * - 新布局：历年试卷/题库/行测/catalog.json（行测与申论分开）；
 * - 旧布局：题库/行测/catalog.json（历史数据）。
 * 用户选择「题库」根目录时自动下钻到「行测」。
 */
function normalizeSourceRoot(root: string): string {
  if (isValidSourceRoot(root)) return root;
  const nested = path.join(root, '行测');
  if (isValidSourceRoot(nested)) return nested;
  return root;
}

/**
 * 2026-11-30 目录迁移：题库/ 与 题库答案及解析/ 已整体移动到 gongkao-app/历年试卷/ 下。
 * 旧数据库里保存的 source.library.root 仍是旧路径；只有当旧路径失效、新路径存在时才改写，
 * 不碰用户自定义在其它位置的合法目录。
 */
function migrateLegacyLibraryPath(root: string): string {
  const normalized = path.normalize(root);
  if (!existsSync(normalized)) {
    const marker = `${path.sep}题库`;
    const index = normalized.lastIndexOf(marker);
    if (index !== -1) {
      const parent = normalized.slice(0, index);
      if (path.basename(parent) !== '历年试卷') {
        const candidate = path.join(parent, '历年试卷', normalized.slice(index + 1));
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  return normalized;
}

/** 读取用户设置的源题库目录（不校验存在性，用于 UI 展示 / 重新选择） */
export function getConfiguredSourceRoot(ctx: DbContext): string | null {
  const configured = readKv(ctx, ROOT_KEY);
  return configured === null ? null : migrateLegacyLibraryPath(configured);
}

/**
 * 当前生效的源题库根目录：
 * 1) 用户设置（必须仍有 catalog.json）；
 * 2) 环境变量 GONGKAO_SOURCE_LIBRARY_ROOT；
 * 3) 开发态 app.getAppPath()/历年试卷/题库（旧题库/ 保留兼容）；
 * 4) cwd 及 cwd/gongkao-app 下的历年试卷/题库（旧题库/ 保留兼容）。
 */
export function resolveSourceRoot(ctx: DbContext): string | null {
  const rawConfigured = readKv(ctx, ROOT_KEY);
  const configured = rawConfigured === null ? null : migrateLegacyLibraryPath(rawConfigured);
  if (configured !== null && isValidSourceRoot(normalizeSourceRoot(configured))) {
    if (rawConfigured !== null && configured !== rawConfigured) {
      writeKv(ctx, ROOT_KEY, configured);
    }
    return normalizeSourceRoot(configured);
  }
  const rawEnvRoot = process.env['GONGKAO_SOURCE_LIBRARY_ROOT'];
  const envRoot = rawEnvRoot === undefined || rawEnvRoot === '' ? undefined : migrateLegacyLibraryPath(rawEnvRoot);
  if (envRoot !== undefined && isValidSourceRoot(normalizeSourceRoot(envRoot))) return normalizeSourceRoot(envRoot);
  const candidates: string[] = [];
  try {
    candidates.push(
      path.join(app.getAppPath(), '历年试卷', '题库'),
      path.join(app.getAppPath(), '题库')
    );
  } catch {
    // Node 测试环境没有 electron.app
  }
  candidates.push(
    path.join(process.cwd(), '历年试卷', '题库'),
    path.join(process.cwd(), '题库'),
    path.join(process.cwd(), 'gongkao-app', '历年试卷', '题库'),
    path.join(process.cwd(), 'gongkao-app', '题库')
  );
  for (const root of candidates) {
    const normalized = normalizeSourceRoot(root);
    if (isValidSourceRoot(normalized)) return normalized;
  }
  return null;
}

/** 设置源题库目录；返回生效目录（路径不合法时抛中文错误） */
export function setSourceRoot(ctx: DbContext, root: string): string {
  const normalized = normalizeSourceRoot(path.resolve(root.trim()));
  if (!isValidSourceRoot(normalized)) {
    throw new Error(`目录里没有找到 catalog.json（或 行测/catalog.json）：${path.resolve(root.trim())}`);
  }
  writeKv(ctx, ROOT_KEY, normalized);
  // 换源目录后旧索引必须失效，否则回源修复会把新库里的题指向旧 JSON。
  ctx.raw.prepare('DELETE FROM source_question_index').run();
  ctx.raw.prepare('DELETE FROM app_kv WHERE key IN (?, ?)').run(INDEX_TIME_KEY, INDEX_COMPLETE_KEY);
  return normalized;
}

function readCatalog(root: string): SourceCatalog {
  const file = path.join(root, 'catalog.json');
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`catalog.json 无法解析：${file}（${error instanceof Error ? error.message : String(error)}）`);
  }
  if (typeof parsed !== 'object' || parsed === null || !Array.isArray((parsed as { papers?: unknown }).papers)) {
    throw new Error(`catalog.json 结构不正确：${file}`);
  }
  const catalog = parsed as SourceCatalog;
  for (const paper of catalog.papers) {
    if (!Array.isArray(paper.questionIds) || typeof paper.questionCount !== 'number') {
      throw new Error(`catalog.json 试卷条目缺少 questionIds/questionCount：${file}`);
    }
  }
  return catalog;
}

function jsonPathOf(root: string, paper: CatalogPaper): string {
  const base = String(paper.pdfFile).replace(/\.pdf$/i, '');
  return path.join(root, paper.folder, `${base}.json`);
}

function pdfPathOf(root: string, paper: CatalogPaper): string {
  return path.join(root, paper.folder, paper.pdfFile);
}

/* ============================== 源题库总览 ============================== */

interface ImportedPaperRow {
  id: string;
  source: string;
  linked: number;
}

function importedPaperMap(ctx: DbContext): Map<string, ImportedPaperRow> {
  const rows = ctx.raw
    .prepare(
      `SELECT p.id AS id, p.source AS source, COUNT(pq.question_id) AS linked
       FROM papers p LEFT JOIN paper_questions pq ON pq.paper_id = p.id
       GROUP BY p.id, p.source`
    )
    .all() as ImportedPaperRow[];
  const map = new Map<string, ImportedPaperRow>();
  for (const row of rows) {
    map.set(row.id, row);
    map.set(`source:${row.source}`, row);
  }
  return map;
}

function statusOf(
  paper: CatalogPaper,
  jsonAvailable: boolean,
  imported: ImportedPaperRow | undefined
): SourcePaperStatus {
  if (imported !== undefined) {
    return imported.linked >= paper.questionCount ? 'imported' : 'partial';
  }
  return jsonAvailable ? 'available' : 'missing';
}

export function getSourceLibraryOverview(ctx: DbContext): SourceLibraryOverview {
  const root = resolveSourceRoot(ctx);
  if (root === null) {
    return {
      root: getConfiguredSourceRoot(ctx),
      available: false,
      totalPapers: 0,
      importedPapers: 0,
      optionalPapers: 0,
      totalQuestionSlots: 0,
      uniqueQuestions: 0,
      groups: [],
      regions: [],
      papers: [],
      indexedQuestions: countSourceIndex(ctx),
      indexBuiltAt: readIndexBuiltAt(ctx)
    };
  }
  let catalog: SourceCatalog;
  try {
    catalog = readCatalog(root);
  } catch (error) {
    console.warn('[source] catalog unreadable:', error);
    // 目录存在但 catalog 损坏时，地区题库页明确显示不可用，不让 JSON SyntaxError 冲到渲染层。
    return {
      root,
      available: false,
      totalPapers: 0,
      importedPapers: 0,
      optionalPapers: 0,
      totalQuestionSlots: 0,
      uniqueQuestions: 0,
      groups: [],
      regions: [],
      papers: [],
      indexedQuestions: countSourceIndex(ctx),
      indexBuiltAt: readIndexBuiltAt(ctx)
    };
  }
  const imported = importedPaperMap(ctx);
  const unique = new Set<number>();
  let totalQuestionSlots = 0;
  const groups = new Map<string, SourceLibraryGroup>();
  const regions = new Set<string>();
  const papersOut: SourceLibraryPaper[] = [];

  for (const paper of catalog.papers) {
    totalQuestionSlots += paper.questionIds.length;
    for (const id of paper.questionIds) unique.add(id);
    const id = sourcePaperDbId(paper.paperId);
    const importedRow = imported.get(id) ?? imported.get(`source:${paper.source}`);
    const jsonAvailable = existsSync(jsonPathOf(root, paper));
    const pdfAvailable = existsSync(pdfPathOf(root, paper));
    const status = statusOf(paper, jsonAvailable, importedRow);
    const group = groups.get(paper.group) ?? { group: paper.group, total: 0, imported: 0 };
    group.total += 1;
    if (status === 'imported' || status === 'partial') group.imported += 1;
    groups.set(paper.group, group);
    regions.add(paper.region);
    papersOut.push({
      paperId: paper.paperId,
      id,
      source: paper.source,
      rawName: paper.rawName,
      year: paper.year,
      group: paper.group,
      region: paper.region,
      variant: paper.variant,
      difficulty: paper.difficulty,
      questionCount: paper.questionCount,
      chapters: paper.chapters,
      folder: paper.folder,
      pdfFile: paper.pdfFile,
      jsonAvailable,
      pdfAvailable,
      imported: status === 'imported',
      linkedCount: importedRow?.linked ?? 0,
      status
    });
  }

  return {
    root,
    available: true,
    totalPapers: papersOut.length,
    // partial（已入库但缺题）也算「已入库」：否则页头显示已入库 N 套，
    // 列表里却有 N + partial 套状态为已入库，口径互相矛盾。
    importedPapers: papersOut.filter((p) => p.status === 'imported' || p.status === 'partial').length,
    optionalPapers: papersOut.filter((p) => p.status !== 'imported' && p.status !== 'partial').length,
    totalQuestionSlots,
    uniqueQuestions: unique.size,
    groups: [...groups.values()],
    regions: [...regions].filter((r) => r !== '').sort((a, b) => a.localeCompare(b, 'zh-CN')),
    papers: papersOut,
    indexedQuestions: countSourceIndex(ctx),
    indexBuiltAt: readIndexBuiltAt(ctx)
  };
}

/* ============================== 图片资产 ============================== */

interface AssetEntry {
  url: string;
  file: string;
  type: string;
  size: number;
  sha256: string;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ',
  thinsp: ' ', hellip: '…', mdash: '—', ndash: '–', ldquo: '“', rdquo: '”',
  lsquo: '‘', rsquo: '’', middot: '·', times: '×', divide: '÷', plusmn: '±',
  deg: '°', permil: '‰', le: '≤', ge: '≥', ne: '≠', rarr: '→', larr: '←',
  uarr: '↑', darr: '↓'
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g, (match, body: string) => {
    if (body[0] === '#') {
      const isHex = body[1] === 'x' || body[1] === 'X';
      const cp = Number.parseInt(isHex ? body.slice(2) : body.slice(1), isHex ? 16 : 10);
      if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return match;
      try {
        return String.fromCodePoint(cp);
      } catch {
        return match;
      }
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

function normalizeImageSrc(src: string): string {
  let url = decodeEntities(src.trim().replace(/&amp;/g, '&'));
  if (url.startsWith('//')) url = `https:${url}`;
  if (!/^https?:\/\//.test(url)) throw new Error(`图片地址不是 http(s)：${src}`);
  return url;
}

function sniffMime(bytes: Buffer, contentType: string, url: string): string {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  if (bytes.length >= 6 && (bytes.subarray(0, 6).toString() === 'GIF89a' || bytes.subarray(0, 6).toString() === 'GIF87a')) return 'image/gif';
  if (/^image\/(?:png|jpeg|webp|gif)/i.test(contentType)) return contentType.split(';')[0] ?? 'image/png';
  throw new Error(`无法识别图片类型：${url}`);
}

export const SOURCE_IMAGE_TIMEOUT_MS = 30_000;

async function downloadImage(
  url: string,
  attempt = 1,
  timeoutMs: number = SOURCE_IMAGE_TIMEOUT_MS
): Promise<{ bytes: Buffer; contentType: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140 Safari/537.36',
        referer: 'https://www.fenbi.com/'
      },
      signal: controller.signal
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length === 0) throw new Error('响应为空');
    return { bytes, contentType: res.headers.get('content-type') ?? '' };
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(`图片下载超时（${Math.round(timeoutMs / 1000)} 秒）：${url}`);
    }
    if (attempt < 3) {
      await new Promise((r) => setTimeout(r, 300 * attempt));
      return downloadImage(url, attempt + 1, timeoutMs);
    }
    throw new Error(`图片下载失败 ${url}：${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timer);
  }
}

/** 图片缓存：复用 历年试卷/题库/.build/assets/index.json，新图下载后写回同一目录 */
class AssetStore {
  private readonly dir: string;
  private readonly indexPath: string;
  private readonly byUrl: Map<string, AssetEntry>;
  private readonly timeoutMs: number;

  constructor(root: string, timeoutMs: number = SOURCE_IMAGE_TIMEOUT_MS) {
    this.timeoutMs = timeoutMs;
    // 构建缓存统一放在科目根目录（历年试卷/题库/.build/assets）；源根目录可能是其下的
    // 行测 / 申论 子目录，优先复用上级共享缓存，旧的“科目内 .build”布局仍兼容。
    const ownDir = path.join(root, '.build', 'assets');
    const sharedDir = path.join(path.dirname(root), '.build', 'assets');
    this.dir = !existsSync(ownDir) && existsSync(sharedDir) ? sharedDir : ownDir;
    this.indexPath = path.join(this.dir, 'index.json');
    this.byUrl = new Map();
    if (existsSync(this.indexPath)) {
      try {
        const list = JSON.parse(readFileSync(this.indexPath, 'utf8')) as AssetEntry[];
        for (const entry of list) this.byUrl.set(entry.url, entry);
      } catch {
        // 坏索引不阻断导入：后续按 URL 重新下载
      }
    }
  }

  private save(): void {
    mkdirSync(this.dir, { recursive: true });
    const sorted = [...this.byUrl.values()].sort((a, b) => a.url.localeCompare(b.url));
    writeFileSync(this.indexPath, JSON.stringify(sorted, null, 2) + '\n', 'utf8');
  }

  async ensure(urls: readonly string[]): Promise<void> {
    // 索引里有记录 ≠ 文件还在：用户清理 .build/assets 或复制目录后，必须重新下载，
    // 否则 dataUri() 会在导入中途才抛「图片未缓存」，整批导入失败。
    const todo = [...new Set(urls)].filter((url) => {
      const entry = this.byUrl.get(url);
      if (entry === undefined) return true;
      if (!existsSync(path.join(this.dir, entry.file))) {
        this.byUrl.delete(url);
        return true;
      }
      return false;
    });
    let cursor = 0;
    const workers = Array.from({ length: Math.min(8, todo.length) }, async () => {
      while (true) {
        const index = cursor;
        cursor += 1;
        const url = todo[index];
        if (url === undefined) return;
        const { bytes, contentType } = await downloadImage(url, 1, this.timeoutMs);
        const type = sniffMime(bytes, contentType, url);
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const ext = type === 'image/jpeg' ? 'jpg' : type.split('/')[1] ?? 'png';
        const file = `${sha256.slice(0, 32)}.${ext}`;
        mkdirSync(this.dir, { recursive: true });
        writeFileSync(path.join(this.dir, file), bytes);
        this.byUrl.set(url, { url, file, type, size: bytes.length, sha256 });
      }
    });
    await Promise.all(workers);
    if (todo.length > 0) this.save();
  }

  dataUri(url: string): string {
    const entry = this.byUrl.get(url);
    if (entry === undefined) throw new Error(`图片未缓存：${url}`);
    const bytes = readFileSync(path.join(this.dir, entry.file));
    return `data:${entry.type};base64,${bytes.toString('base64')}`;
  }
}

/* ============================== HTML -> Markdown ============================== */

function collectImageUrls(html: string, out: Set<string>): void {
  if (typeof html !== 'string') return;
  for (const match of html.matchAll(/<img\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    const raw = match[1] ?? match[2];
    if (raw === undefined || raw.trim() === '') throw new Error('图片缺少 src');
    out.add(normalizeImageSrc(raw));
  }
  // 源数据里也可能直接是 Markdown 图片：远程 http(s) 图片同样要下载并内嵌，
  // 否则离线打开时图片全部裂开，且 has_images 与「离线可用」承诺不一致。
  for (const match of html.matchAll(/!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/gi)) {
    const raw = match[1];
    if (raw !== undefined && raw.trim() !== '') out.add(raw.trim());
  }
}

function htmlToMarkdown(html: string, assets: AssetStore): string {
  if (typeof html !== 'string' || html.trim() === '') return '';
  let text = html;
  text = text.replace(/<img\b[^>]*>/gi, (tag) => {
    const match = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const raw = match?.[1] ?? match?.[2];
    if (raw === undefined || raw.trim() === '') throw new Error(`<img> 缺少 src：${tag.slice(0, 100)}`);
    const url = normalizeImageSrc(raw);
    return `\n\n![图片](${assets.dataUri(url)})\n\n`;
  });
  // Markdown 远程图片 -> 本地 data URI（离线可用）
  text = text.replace(/!\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/gi, (_full, alt: string, url: string) => {
    return `![${alt}](${assets.dataUri(url.trim())})`;
  });
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<\/p\s*>/gi, '\n\n');
  text = text.replace(/<p\b[^>]*>/gi, '');
  text = text.replace(/<\/?(?:span|b|strong|u|i|em)\b[^>]*>/gi, '');
  text = text.replace(/<[^>]+>/g, '');
  text = decodeEntities(text);
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/^[ \t]+/gm, '')
    .replace(/[ \t]+$/gm, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/* ============================== 源 JSON -> DTO ============================== */

const CHAPTER_MODULE: Record<string, string> = {
  政治理论: 'political_theory',
  常识判断: 'common_knowledge',
  言语理解与表达: 'verbal',
  数量关系: 'quantitative',
  判断推理: 'judgment',
  资料分析: 'data_analysis'
};

function moduleForChapter(name: string): QuestionImportDto['module'] {
  const direct = CHAPTER_MODULE[name];
  if (direct !== undefined) return direct as QuestionImportDto['module'];
  if (name.includes('政治')) return 'political_theory';
  if (name.includes('常识')) return 'common_knowledge';
  if (name.includes('言语')) return 'verbal';
  if (name.includes('数量')) return 'quantitative';
  if (name.includes('判断')) return 'judgment';
  if (name.includes('资料')) return 'data_analysis';
  return 'common_knowledge';
}

function normalizeDifficulty(raw: unknown): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return 3;
  return Math.min(5, Math.max(1, Math.ceil((value * 5) / 8)));
}

function chapterForIndex(paper: CatalogPaper, index: number): PaperChapter {
  let current = 0;
  for (const chapter of paper.chapters) {
    current += chapter.questionCount;
    if (index < current) return chapter;
  }
  return paper.chapters[paper.chapters.length - 1] ?? { name: '未分类', questionCount: paper.questionCount };
}

function answerFor(question: SourceQuestion): string | string[] {
  const type = Number(question.type);
  const rawChoice = String(question.correctAnswer?.choice ?? '').trim();
  if (type === 12) {
    const text = String(question.correctAnswer?.answer ?? '')
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, '')
      .trim();
    if (['正确', '对', '√', '是', 'true', 'T'].includes(text)) return 'true';
    if (['错误', '错', '×', '否', 'false', 'F'].includes(text)) return 'false';
    throw new Error(`判断题答案无法识别：${text}`);
  }
  if (type === 5) {
    if (rawChoice === '0') return 'true';
    if (rawChoice === '1') return 'false';
    throw new Error(`判断题答案下标不合法：${rawChoice}`);
  }
  if (rawChoice === '') throw new Error('正确答案为空');
  const letters = rawChoice.split(',').map((part) => {
    const n = Number.parseInt(part.trim(), 10);
    if (!Number.isInteger(n) || n < 0 || n > 25) throw new Error(`正确答案下标不合法：${rawChoice}`);
    return String.fromCharCode(65 + n);
  });
  if (type === 2 || type === 3) return letters;
  if (type === 1) {
    if (letters.length !== 1) throw new Error(`单选题答案不是单个选项：${rawChoice}`);
    return letters[0] as string;
  }
  throw new Error(`暂不支持的源题型：type=${String(question.type)}`);
}

function questionTypeFor(sourceType: number): QuestionImportDto['type'] {
  if (sourceType === 1) return 'single_choice';
  if (sourceType === 2 || sourceType === 3) return 'multiple_choice';
  if (sourceType === 5 || sourceType === 12) return 'true_false';
  throw new Error(`暂不支持的源题型：type=${sourceType}`);
}

interface SourceAccessory {
  type?: number;
  options?: string[];
  content?: string;
}

interface SourceQuestion {
  id: number;
  content: string;
  material?: string | null;
  type: number;
  difficulty?: number;
  accessories?: SourceAccessory[];
  correctAnswer?: { choice?: string; answer?: string };
  solution?: string;
  materialIndexes?: number[] | null;
  solutionAccessories?: SourceAccessory[];
}

interface SourceMaterial {
  id: number;
  content: string;
}

interface SourceBundle {
  paperId: number;
  info: { name?: string };
  solutions: { solutions: SourceQuestion[]; materials?: SourceMaterial[] };
  keypoints: Array<Array<{ name?: string }>>;
}

function readSourceBundle(file: string): SourceBundle {
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  const bundle = parsed as SourceBundle;
  if (!Array.isArray(bundle.solutions?.solutions)) {
    throw new Error(`源 JSON 缺少 solutions：${file}`);
  }
  return bundle;
}

interface PaperBuildResult {
  dtos: QuestionImportDto[];
  warnings: string[];
}

async function buildPaperDtos(
  root: string,
  paper: CatalogPaper,
  assets: AssetStore
): Promise<PaperBuildResult> {
  const file = jsonPathOf(root, paper);
  if (!existsSync(file)) throw new Error(`源 JSON 不存在：${file}`);
  const bundle = readSourceBundle(file);
  const solutions = bundle.solutions.solutions;
  if (solutions.length !== paper.questionCount) {
    throw new Error(`源题量不符：catalog=${paper.questionCount}，JSON=${solutions.length}`);
  }
  const byId = new Map(solutions.map((q) => [Number(q.id), q]));
  if (paper.questionIds.length !== paper.questionCount) {
    throw new Error(`catalog.questionIds 数量 ${paper.questionIds.length} != 题量 ${paper.questionCount}`);
  }

  // 先把整套卷的图片全部缓存，任何一张失败都会让本套卷导入失败（不产生半套卷）。
  const urls = new Set<string>();
  for (const question of solutions) {
    collectImageUrls(question.content, urls);
    collectImageUrls(question.solution ?? '', urls);
    for (const accessory of question.accessories ?? []) {
      for (const option of accessory.options ?? []) collectImageUrls(option, urls);
    }
    for (const accessory of question.solutionAccessories ?? []) {
      collectImageUrls(accessory.content ?? '', urls);
    }
  }
  for (const material of bundle.solutions.materials ?? []) collectImageUrls(material.content, urls);
  await assets.ensure([...urls]);

  const keypoints = bundle.keypoints;
  const warnings: string[] = [];
  const dtos: QuestionImportDto[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < paper.questionIds.length; index += 1) {
    const externalId = String(paper.questionIds[index]);
    const question = byId.get(Number(externalId));
    if (question === undefined) throw new Error(`源 JSON 缺少题目 ${externalId}`);
    if (seen.has(externalId)) continue;
    seen.add(externalId);
    const chapter = chapterForIndex(paper, index);
    const module = moduleForChapter(chapter.name);
    if (CHAPTER_MODULE[chapter.name] === undefined) {
      warnings.push(`章节「${chapter.name}」未在标准模块表中，按常识判断归类`);
    }
    const kp = keypoints[index]?.[0]?.name;
    const subModule = typeof kp === 'string' && kp.trim() !== '' ? kp.trim() : chapter.name;
    const type = questionTypeFor(Number(question.type));
    const sourceType = Number(question.type);
    const options: Record<string, string> | undefined =
      sourceType === 5 || sourceType === 12
        ? undefined
        : buildOptions(question, assets);
    const materialInfo = buildMaterial(bundle, question, assets);
    let explanation = htmlToMarkdown(question.solution ?? '', assets);
    for (const accessory of question.solutionAccessories ?? []) {
      if (accessory.type === 181 && typeof accessory.content === 'string') {
        const extra = htmlToMarkdown(accessory.content, assets);
        if (extra !== '') explanation = explanation === '' ? extra : `${explanation}\n\n${extra}`;
      }
    }
    const stem = htmlToMarkdown(question.content, assets);
    if (stem === '') throw new Error(`题目 ${externalId} 题干为空`);
    if (explanation === '') throw new Error(`题目 ${externalId} 解析为空`);
    const correctAnswer = answerFor(question);
    const imageCount = countQuestionImages({
      stem,
      options: options ?? null,
      material: materialInfo.material ?? null,
      explanation
    });
    dtos.push({
      type,
      stem,
      ...(options === undefined ? {} : { options }),
      correctAnswer,
      explanation,
      module,
      subModule,
      difficulty: normalizeDifficulty(question.difficulty),
      source: paper.source,
      year: paper.year,
      ...(materialInfo.material === undefined ? {} : { material: materialInfo.material }),
      ...(materialInfo.groupId === undefined ? {} : { groupId: materialInfo.groupId }),
      externalId,
      fingerprintKey: externalId,
      region: paper.region,
      paperKey: paper.source,
      hasImages: imageCount > 0,
      imageCount
    });
  }
  if (dtos.length !== paper.questionCount) {
    throw new Error(`转换后题量 ${dtos.length} != 卷面题量 ${paper.questionCount}`);
  }
  return { dtos, warnings };
}

function buildOptions(question: SourceQuestion, assets: AssetStore): Record<string, string> {
  const accessory = (question.accessories ?? []).find((a) => a.type === 101 || a.type === 102);
  if (accessory === undefined || !Array.isArray(accessory.options)) {
    throw new Error(`题目 ${String(question.id)} 缺少选项`);
  }
  const options: Record<string, string> = {};
  accessory.options.forEach((option, index) => {
    options[String.fromCharCode(65 + index)] = htmlToMarkdown(
      typeof option === 'string' ? option : '',
      assets
    );
  });
  return options;
}

function buildMaterial(
  bundle: SourceBundle,
  question: SourceQuestion,
  assets: AssetStore
): { material?: string; groupId?: string } {
  const indexes = Array.isArray(question.materialIndexes) ? question.materialIndexes : [];
  if (indexes.length === 0) return {};
  const parts: string[] = [];
  for (const index of indexes) {
    const material = bundle.solutions.materials?.[index];
    if (material === undefined) throw new Error(`题目 ${String(question.id)} 的材料下标越界：${index}`);
    const text = htmlToMarkdown(material.content, assets);
    if (text !== '') parts.push(text);
  }
  if (parts.length === 0) return {};
  const first = bundle.solutions.materials?.[indexes[0] ?? -1];
  return {
    material: parts.join('\n\n---\n\n'),
    ...(first === undefined ? {} : { groupId: `fenbi-material-${first.id}` })
  };
}

/* ============================== 导入源卷 ============================== */

function validateDto(dto: QuestionImportDto): string | null {
  if (dto.stem.trim() === '') return '题干为空';
  if (String(dto.explanation ?? '').trim() === '') return '解析为空';
  const isChoice = dto.type === 'single_choice' || dto.type === 'multiple_choice';
  // 选择题必须有至少两个选项；只有答案而没有选项会让做题页无法作答。
  if (isChoice) {
    const optionCount = dto.options !== undefined ? Object.keys(dto.options).length : 0;
    if (optionCount < 2) return '选择题至少需要 2 个选项';
  }
  if (dto.type === 'multiple_choice') {
    if (!Array.isArray(dto.correctAnswer)) return '多选题答案必须是字母数组';
    if (dto.correctAnswer.length === 0) return '多选题答案为空';
  } else if (dto.type === 'single_choice') {
    if (typeof dto.correctAnswer !== 'string' || dto.correctAnswer.trim() === '') return '单选题答案为空';
  } else if (dto.type === 'true_false') {
    if (typeof dto.correctAnswer !== 'string' || !['true', 'false'].includes(dto.correctAnswer)) {
      return '判断题答案必须是 true/false';
    }
  }
  if (dto.options !== undefined) {
    const letters = new Set(Object.keys(dto.options));
    const answers = Array.isArray(dto.correctAnswer) ? dto.correctAnswer : [dto.correctAnswer];
    for (const answer of answers) {
      if (!letters.has(String(answer).toUpperCase())) return `答案 ${String(answer)} 不在选项范围内`;
    }
  }
  return null;
}

function paperPosition(paper: CatalogPaper): Array<{ sectionIndex: number; questionNumber: number }> {
  const positions: Array<{ sectionIndex: number; questionNumber: number }> = [];
  let number = 1;
  for (let sectionIndex = 0; sectionIndex < paper.chapters.length; sectionIndex += 1) {
    const chapter = paper.chapters[sectionIndex];
    for (let i = 0; i < (chapter?.questionCount ?? 0); i += 1) {
      positions.push({ sectionIndex, questionNumber: number });
      number += 1;
    }
  }
  if (positions.length !== paper.questionCount) {
    return Array.from({ length: paper.questionCount }, (_, i) => ({
      sectionIndex: 0,
      questionNumber: i + 1
    }));
  }
  return positions;
}

function upsertPaper(
  ctx: DbContext,
  paper: CatalogPaper,
  questionIdsByExternal: Map<string, string>,
  root: string
): number {
  const id = sourcePaperDbId(paper.paperId);
  const now = Date.now();
  // 保存**相对路径**：换源题库根目录后仍能按新根解析；绝对路径会在移动目录后
  // 指向旧位置（resolvePaperPdf 也不再接受当前根之外的绝对路径）。
  const absolutePdf = pdfPathOf(root, paper);
  const relativePdf =
    existsSync(absolutePdf) && !path.isAbsolute(paper.pdfFile)
      ? path.relative(root, absolutePdf).replace(/\\/g, '/')
      : null;
  const linked = paper.questionIds
    .map((externalId) => questionIdsByExternal.get(String(externalId)))
    .filter((value): value is string => value !== undefined);
  if (linked.length !== paper.questionCount) {
    throw new Error(`试卷「${paper.source}」只关联到 ${linked.length}/${paper.questionCount} 道题`);
  }
  let imageQuestions = 0;
  const rows = ctx.orm
    .select({ id: questions.id, hasImages: questions.hasImages })
    .from(questions)
    .where(inArray(questions.id, linked))
    .all();
  const imageById = new Map(rows.map((r) => [r.id, r.hasImages]));
  for (const questionId of linked) if (imageById.get(questionId) === true) imageQuestions += 1;

  ctx.orm.transaction(() => {
    ctx.orm
      .insert(papers)
      .values({
        id,
        source: paper.source,
        year: paper.year,
        region: paper.region,
        examType: paper.group,
        variant: paper.variant,
        difficulty: paper.difficulty,
        questionCount: paper.questionCount,
        imageQuestionCount: imageQuestions,
        chapters: paper.chapters,
        pdfFile: relativePdf,
        sourceUrl: null,
        createdAt: now,
        updatedAt: now
      })
      .onConflictDoUpdate({
        target: papers.id,
        set: {
          source: paper.source,
          year: paper.year,
          region: paper.region,
          examType: paper.group,
          variant: paper.variant,
          difficulty: paper.difficulty,
          questionCount: paper.questionCount,
          imageQuestionCount: imageQuestions,
          chapters: paper.chapters,
          // 源 PDF 暂时缺失时保留数据库里已有的可用路径，不能用 null 覆盖
          ...(relativePdf !== null ? { pdfFile: relativePdf } : {}),
          updatedAt: now
        }
      })
      .run();
    ctx.orm.delete(paperQuestions).where(eq(paperQuestions.paperId, id)).run();
    const positions = paperPosition(paper);
    paper.questionIds.forEach((externalId, index) => {
      const questionId = questionIdsByExternal.get(String(externalId));
      if (questionId === undefined) return;
      const position = positions[index] ?? { sectionIndex: 0, questionNumber: index + 1 };
      ctx.orm
        .insert(paperQuestions)
        .values({
          paperId: id,
          questionId,
          sectionIndex: position.sectionIndex,
          questionNumber: position.questionNumber
        })
        .onConflictDoNothing()
        .run();
    });
    ctx.raw
      .prepare(
        `UPDATE questions SET region = CASE WHEN region = '' OR region IS NULL THEN ? ELSE region END
         WHERE id IN (${linked.map(() => '?').join(',')})`
      )
      .run(paper.region, ...linked);
  });
  return linked.length;
}

async function importOnePaper(
  ctx: DbContext,
  root: string,
  paper: CatalogPaper,
  assets: AssetStore,
  onQuestionProgress?: (processedInPaper: number) => void
): Promise<{ imported: number; skipped: number }> {
  const imported = importedPaperMap(ctx);
  const existing =
    imported.get(sourcePaperDbId(paper.paperId)) ?? imported.get(`source:${paper.source}`);
  if (existing !== undefined && existing.linked >= paper.questionCount) {
    onQuestionProgress?.(paper.questionCount);
    return { imported: 0, skipped: paper.questionCount };
  }
  const { dtos } = await buildPaperDtos(root, paper, assets);
  for (const dto of dtos) {
    const error = validateDto(dto);
    if (error !== null) throw new Error(`题目 ${String(dto.externalId)} 校验失败：${error}`);
  }
  const summary = executeImport(
    ctx,
    dtos,
    'skip',
    onQuestionProgress === undefined
      ? null
      : (progress) => {
          onQuestionProgress(Math.min(paper.questionCount, progress.processed));
        },
    true,
    {
      sourceFile: `source-library:${paper.folder}/${String(paper.pdfFile).replace(/\.pdf$/i, '')}.json`,
      format: 'json'
    }
  );
  if (summary.failed.length > 0) {
    throw new Error(
      `有 ${summary.failed.length} 道题入库失败：${summary.failed
        .slice(0, 3)
        .map((f) => `第 ${f.index + 1} 题 ${f.reason}`)
        .join('；')}`
    );
  }
  const externalIds = dtos.map((dto) => String(dto.externalId));
  const questionRows: Array<{ id: string; externalId: string | null }> = [];
  for (let offset = 0; offset < externalIds.length; offset += 500) {
    const chunk = externalIds.slice(offset, offset + 500);
    questionRows.push(
      ...ctx.orm
        .select({ id: questions.id, externalId: questions.externalId })
        .from(questions)
        .where(inArray(questions.externalId, chunk))
        .all()
    );
  }
  const byExternal = new Map(
    questionRows
      .filter((row): row is { id: string; externalId: string } => row.externalId !== null)
      .map((row) => [row.externalId, row.id])
  );
  upsertPaper(ctx, paper, byExternal, root);
  indexSinglePaper(ctx, root, paper);
  return { imported: summary.imported, skipped: summary.skipped };
}

/** 导入指定源卷（paperIds 来自 catalog.paperId），并通过回调实时汇报题数/套数/实测速度 */
export async function importSourcePapers(
  ctx: DbContext,
  paperIds: readonly number[],
  onProgress?: (progress: SourceImportProgress) => void
): Promise<SourceImportResult> {
  const root = resolveSourceRoot(ctx);
  if (root === null) {
    throw new Error('未找到源题库目录（需要包含 catalog.json 的 历年试卷/题库/），请先在「地区题库」选择目录');
  }
  const catalog = readCatalog(root);
  const byId = new Map(catalog.papers.map((paper) => [paper.paperId, paper]));
  const assets = new AssetStore(root);
  const failures: SourceImportFailure[] = [];
  let importedPapers = 0;
  let importedQuestions = 0;
  let skippedQuestions = 0;
  let skippedPapers = 0;

  const validPapers = paperIds
    .map((paperId) => byId.get(paperId))
    .filter((paper): paper is CatalogPaper => paper !== undefined);
  const questionsTotal = validPapers.reduce((sum, paper) => sum + paper.questionCount, 0);
  const startedAt = Date.now();
  let processedQuestions = 0;
  const emit = (
    stage: SourceImportProgress['stage'],
    paperIndex: number,
    paperSource: string,
    message: string
  ): void => {
    const elapsedMs = Math.max(0, Date.now() - startedAt);
    onProgress?.({
      stage,
      paperIndex,
      paperTotal: paperIds.length,
      paperSource,
      questionsProcessed: processedQuestions,
      questionsTotal,
      questionsImported: importedQuestions,
      questionsSkipped: skippedQuestions,
      ...(elapsedMs >= 200 && processedQuestions > 0
        ? { questionsPerSecond: Math.round((processedQuestions / (elapsedMs / 1000)) * 10) / 10 }
        : {}),
      elapsedMs,
      message
    });
  };

  emit('start', 0, '', `准备导入 ${validPapers.length} 套卷 / ${questionsTotal} 题…`);
  let done = 0;
  for (const paperId of paperIds) {
    done += 1;
    const paper = byId.get(paperId);
    if (paper === undefined) {
      failures.push({
        kind: 'paper',
        paperId,
        source: `paperId=${paperId}`,
        reason: 'catalog.json 中没有这套卷'
      });
      continue;
    }
    const baseProcessed = processedQuestions;
    emit('import', done, paper.source, `正在导入「${paper.source}」…`);
    try {
      const result = await importOnePaper(ctx, root, paper, assets, (processedInPaper) => {
        processedQuestions = baseProcessed + Math.min(paper.questionCount, processedInPaper);
        emit(
          'import',
          done,
          paper.source,
          `正在导入「${paper.source}」：${processedQuestions}/${questionsTotal} 题`
        );
      });
      if (result.imported > 0 || result.skipped === paper.questionCount) importedPapers += 1;
      importedQuestions += result.imported;
      skippedQuestions += result.skipped;
      processedQuestions = baseProcessed + paper.questionCount;
      if (result.imported === 0) skippedPapers += 1;
      emit(
        'import',
        done,
        paper.source,
        `已完成「${paper.source}」：新入库 ${result.imported}，已存在 ${result.skipped} 题`
      );
    } catch (error) {
      processedQuestions = baseProcessed + paper.questionCount;
      failures.push({
        kind: 'paper',
        paperId,
        source: paper.source,
        reason: error instanceof Error ? error.message : String(error)
      });
      emit('error', done, paper.source, `「${paper.source}」导入失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const failedPapers = failures.length;
  const message =
    failures.length === 0
      ? `导入完成：${importedPapers} 套 / ${importedQuestions} 道新题，跳过 ${skippedQuestions} 道已存在题`
      : `完成 ${paperIds.length - failedPapers}/${paperIds.length} 套；${failedPapers} 套失败（见下方清单）`;
  emit('done', paperIds.length, '', message);
  return {
    importedPapers,
    importedQuestions,
    skippedPapers,
    failedPapers,
    failures,
    message
  };
}

/* ============================== 源索引 ============================== */

function countSourceIndex(ctx: DbContext): number {
  const row = ctx.raw.prepare('SELECT COUNT(*) AS c FROM source_question_index').get() as
    | { c: number }
    | undefined;
  return row?.c ?? 0;
}

function readIndexBuiltAt(ctx: DbContext): number | null {
  const value = readKv(ctx, INDEX_TIME_KEY);
  if (value === null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** 重建「粉笔题目 id -> 源 JSON」索引（只读 catalog + JSON，不写题目内容） */
export function refreshSourceIndex(ctx: DbContext): { indexed: number; errors: string[] } {
  const root = resolveSourceRoot(ctx);
  if (root === null) throw new Error('未找到源题库目录，无法建立索引');
  const catalog = readCatalog(root);
  const now = Date.now();
  const errors: string[] = [];
  const insert = ctx.raw.prepare(
    `INSERT OR REPLACE INTO source_question_index
     (external_id, paper_id, paper_source, json_path, question_index, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  );
  let indexed = 0;
  ctx.raw.transaction(() => {
    ctx.raw.prepare('DELETE FROM source_question_index').run();
    for (const paper of catalog.papers) {
      const json = jsonPathOf(root, paper);
      if (!existsSync(json)) continue;
      let bundle: SourceBundle;
      try {
        bundle = readSourceBundle(json);
      } catch (error) {
        // 单个坏文件不能中止整个索引刷新：其余卷仍然可回源修复，坏卷在结果中明确列出。
        errors.push(`${paper.source}：${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      const solutions = bundle.solutions.solutions;
      const positionById = new Map<number, number>();
      paper.questionIds.forEach((id, index) => positionById.set(Number(id), index));
      for (let i = 0; i < solutions.length; i += 1) {
        const question = solutions[i];
        if (question === undefined) continue;
        const externalId = String(question.id);
        insert.run(
          externalId,
          paper.paperId,
          paper.source,
          path.relative(root, json),
          positionById.get(Number(question.id)) ?? i,
          now
        );
        indexed += 1;
      }
    }
  })();
  writeKv(ctx, INDEX_TIME_KEY, String(now));
  writeKv(ctx, INDEX_COMPLETE_KEY, '1');
  return { indexed, errors };
}

function ensureSourceIndex(ctx: DbContext): void {
  if (readKv(ctx, INDEX_COMPLETE_KEY) === '1' && countSourceIndex(ctx) > 0) return;
  refreshSourceIndex(ctx);
}

/** 导入单套卷后增量更新源索引，避免已建索引里缺这套卷（回源修复找不到） */
function indexSinglePaper(ctx: DbContext, root: string, paper: CatalogPaper): void {
  const json = jsonPathOf(root, paper);
  if (!existsSync(json)) return;
  const bundle = readSourceBundle(json);
  const now = Date.now();
  const insert = ctx.raw.prepare(
    `INSERT OR REPLACE INTO source_question_index
     (external_id, paper_id, paper_source, json_path, question_index, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  );
  const positionById = new Map<number, number>();
  paper.questionIds.forEach((id, index) => positionById.set(Number(id), index));
  ctx.raw.transaction(() => {
    bundle.solutions.solutions.forEach((question, index) => {
      insert.run(
        String(question.id),
        paper.paperId,
        paper.source,
        path.relative(root, json),
        positionById.get(Number(question.id)) ?? index,
        now
      );
    });
  })();
  writeKv(ctx, INDEX_TIME_KEY, String(now));
}

/* ============================== 回源校验 / 修复 ============================== */

interface DbQuestionRow {
  id: string;
  type: string;
  stem: string;
  options: string | null;
  correct_answer: string;
  explanation: string;
  module: string;
  sub_module: string;
  difficulty: number;
  source: string;
  year: number | null;
  external_id: string | null;
  region: string;
  has_images: number;
  image_count: number;
  material: string | null;
}

function parseOptionsSafe(raw: string | null): Record<string, string> | null {
  if (raw === null || raw.trim() === '') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, string>)
      : null;
  } catch {
    return null;
  }
}

function detectIssues(row: DbQuestionRow): string[] {
  const issues: string[] = [];
  if (row.stem.trim() === '') issues.push('stem');
  // 只有内容包/源题库题才有「回源」语义：手工题允许不填解析、主观题允许空参考答案，
  // 不能把手工作者正常保存的题判成坏题并写 unresolved 日志。
  const sourced = row.external_id !== null && row.external_id.trim() !== '';
  if (!sourced) return issues;
  if (row.explanation.trim() === '') issues.push('explanation');
  if (row.source.trim() === '') {
    issues.push('source');
  }
  let answer: unknown;
  try {
    answer = JSON.parse(row.correct_answer) as unknown;
  } catch {
    answer = row.correct_answer;
  }
  const answerEmpty =
    answer === null ||
    answer === undefined ||
    (typeof answer === 'string' && answer.trim() === '') ||
    (Array.isArray(answer) && answer.length === 0);
  if (answerEmpty) issues.push('correctAnswer');
  if (row.type === 'single_choice' || row.type === 'multiple_choice' || row.type === 'true_false') {
    if (row.options === null || row.options.trim() === '') {
      if (row.type !== 'true_false') issues.push('options');
    } else {
      try {
        const options = JSON.parse(row.options) as Record<string, string>;
        const letters = new Set(Object.keys(options));
        if (row.type !== 'true_false' && letters.size < 2) issues.push('options');
        // 判断题的 true/false 是语义答案，不是选项字母；不要拿它去和 A/B 选项比对。
        if (row.type !== 'true_false') {
          const answers = Array.isArray(answer) ? answer : [answer];
          for (const candidate of answers) {
            if (typeof candidate !== 'string') continue;
            if (!letters.has(candidate.toUpperCase())) {
              issues.push('correctAnswer');
              break;
            }
          }
        }
      } catch {
        issues.push('options');
      }
    }
  }
  return [...new Set(issues)];
}

function sourceIndexRow(
  ctx: DbContext,
  externalId: string
): { paper_id: number; paper_source: string; json_path: string; question_index: number } | null {
  const row = ctx.raw
    .prepare(
      `SELECT paper_id, paper_source, json_path, question_index
       FROM source_question_index WHERE external_id = ?`
    )
    .get(externalId) as
    | { paper_id: number; paper_source: string; json_path: string; question_index: number }
    | undefined;
  return row ?? null;
}

async function buildSingleDto(
  root: string,
  catalogPaper: CatalogPaper,
  question: SourceQuestion,
  index: number,
  assets: AssetStore
): Promise<QuestionImportDto> {
  const urls = new Set<string>();
  collectImageUrls(question.content, urls);
  collectImageUrls(question.solution ?? '', urls);
  for (const accessory of question.accessories ?? []) {
    for (const option of accessory.options ?? []) collectImageUrls(option, urls);
  }
  for (const accessory of question.solutionAccessories ?? []) {
    collectImageUrls(accessory.content ?? '', urls);
  }
  const bundle = readSourceBundle(jsonPathOf(root, catalogPaper));
  for (const materialIndex of question.materialIndexes ?? []) {
    const material = bundle.solutions.materials?.[materialIndex];
    if (material !== undefined) collectImageUrls(material.content, urls);
  }
  await assets.ensure([...urls]);

  const chapter = chapterForIndex(catalogPaper, index);
  const type = questionTypeFor(Number(question.type));
  const sourceType = Number(question.type);
  const options =
    sourceType === 5 || sourceType === 12 ? undefined : buildOptions(question, assets);
  const materialInfo = buildMaterial(bundle, question, assets);
  let explanation = htmlToMarkdown(question.solution ?? '', assets);
  for (const accessory of question.solutionAccessories ?? []) {
    if (accessory.type === 181 && typeof accessory.content === 'string') {
      const extra = htmlToMarkdown(accessory.content, assets);
      if (extra !== '') explanation = explanation === '' ? extra : `${explanation}\n\n${extra}`;
    }
  }
  const stem = htmlToMarkdown(question.content, assets);
  const imageCount = countQuestionImages({
    stem,
    options: options ?? null,
    material: materialInfo.material ?? null,
    explanation
  });
  return {
    type,
    stem,
    ...(options === undefined ? {} : { options }),
    correctAnswer: answerFor(question),
    explanation,
    module: moduleForChapter(chapter.name),
    subModule: bundle.keypoints[index]?.[0]?.name ?? chapter.name,
    difficulty: normalizeDifficulty(question.difficulty),
    source: catalogPaper.source,
    year: catalogPaper.year,
    ...(materialInfo.material === undefined ? {} : { material: materialInfo.material }),
    ...(materialInfo.groupId === undefined ? {} : { groupId: materialInfo.groupId }),
    externalId: String(question.id),
    fingerprintKey: String(question.id),
    region: catalogPaper.region,
    paperKey: catalogPaper.source,
    hasImages: imageCount > 0,
    imageCount
  };
}

function repairLog(
  ctx: DbContext,
  input: {
    questionId: string;
    externalId: string | null;
    field: string;
    before: string;
    after: string;
    sourceFile: string | null;
    status: 'repaired' | 'unresolved';
    message: string | null;
  }
): QuestionRepairInfo {
  const repairedAt = Date.now();
  // unresolved 日志按「题目+字段+源文件+原因」去重，避免每次开练都对同一坏字段追加一条。
  if (input.status === 'unresolved') {
    const existing = ctx.raw
      .prepare(
        `SELECT id, question_id AS questionId, external_id AS externalId, field,
                before_value AS before, after_value AS after, source_file AS sourceFile,
                status, message, repaired_at AS repairedAt
         FROM question_repair_logs
         WHERE question_id = ? AND field = ? AND status = 'unresolved'
           AND COALESCE(source_file, '') = COALESCE(?, '')
           AND COALESCE(message, '') = COALESCE(?, '')
         ORDER BY repaired_at DESC LIMIT 1`
      )
      .get(input.questionId, input.field, input.sourceFile, input.message) as QuestionRepairInfo | undefined;
    if (existing !== undefined) return existing;
  }
  ctx.raw
    .prepare(
      `INSERT INTO question_repair_logs
       (id, question_id, external_id, field, before_value, after_value, source_file, status, message, repaired_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      randomUUID(),
      input.questionId,
      input.externalId,
      input.field,
      input.before,
      input.after,
      input.sourceFile,
      input.status,
      input.message,
      repairedAt
    );
  return {
    questionId: input.questionId,
    externalId: input.externalId,
    field: input.field,
    before: input.before,
    after: input.after,
    sourceFile: input.sourceFile,
    status: input.status,
    message: input.message,
    repairedAt
  };
}

async function repairQuestion(
  ctx: DbContext,
  root: string,
  catalog: SourceCatalog,
  row: DbQuestionRow,
  issues: string[],
  assets: AssetStore
): Promise<QuestionRepairInfo[]> {
  const externalId = row.external_id;
  if (externalId === null || externalId.trim() === '') {
    return issues.map((field) =>
      repairLog(ctx, {
        questionId: row.id,
        externalId: null,
        field,
        before: '',
        after: '',
        sourceFile: null,
        status: 'unresolved',
        message: '题目缺少粉笔唯一 id，无法按 id 回源'
      })
    );
  }
  const indexRow = sourceIndexRow(ctx, externalId);
  if (indexRow === null) {
    return issues.map((field) =>
      repairLog(ctx, {
        questionId: row.id,
        externalId,
        field,
        before: '',
        after: '',
        sourceFile: null,
        status: 'unresolved',
        message: `源索引中没有题目 ${externalId}`
      })
    );
  }
  const catalogPaper = catalog.papers.find((p) => p.paperId === indexRow.paper_id);
  if (catalogPaper === undefined) {
    return issues.map((field) =>
      repairLog(ctx, {
        questionId: row.id,
        externalId,
        field,
        before: '',
        after: '',
        sourceFile: indexRow.json_path,
        status: 'unresolved',
        message: `catalog.json 中没有 paperId=${indexRow.paper_id}`
      })
    );
  }
  const jsonFile = path.join(root, indexRow.json_path);
  let bundle: SourceBundle;
  try {
    bundle = readSourceBundle(jsonFile);
  } catch (error) {
    return issues.map((field) =>
      repairLog(ctx, {
        questionId: row.id,
        externalId,
        field,
        before: '',
        after: '',
        sourceFile: indexRow.json_path,
        status: 'unresolved',
        message: error instanceof Error ? error.message : String(error)
      })
    );
  }
  const sourceQuestion = bundle.solutions.solutions.find((q) => String(q.id) === externalId);
  if (sourceQuestion === undefined) {
    return issues.map((field) =>
      repairLog(ctx, {
        questionId: row.id,
        externalId,
        field,
        before: '',
        after: '',
        sourceFile: indexRow.json_path,
        status: 'unresolved',
        message: `源 JSON 中找不到题目 ${externalId}`
      })
    );
  }
  let dto: QuestionImportDto;
  try {
    dto = await buildSingleDto(
      root,
      catalogPaper,
      sourceQuestion,
      indexRow.question_index,
      assets
    );
  } catch (error) {
    return issues.map((field) =>
      repairLog(ctx, {
        questionId: row.id,
        externalId,
        field,
        before: '',
        after: '',
        sourceFile: indexRow.json_path,
        status: 'unresolved',
        message: `源字段无法安全转换：${error instanceof Error ? error.message : String(error)}`
      })
    );
  }
  const sourceError = validateDto(dto);
  if (sourceError !== null) {
    return issues.map((field) =>
      repairLog(ctx, {
        questionId: row.id,
        externalId,
        field,
        before: '',
        after: '',
        sourceFile: indexRow.json_path,
        status: 'unresolved',
        message: `源数据不合格：${sourceError}`
      })
    );
  }

  const updates: Record<string, unknown> = {};
  const logs: QuestionRepairInfo[] = [];
  const beforeValue = (field: string): string => {
    switch (field) {
      case 'stem':
        return row.stem;
      case 'explanation':
        return row.explanation;
      case 'correctAnswer':
        return row.correct_answer;
      case 'options':
        return row.options ?? '';
      case 'source':
        return row.source;
      default:
        return '';
    }
  };
  const sourceValue = (field: string): string => {
    switch (field) {
      case 'stem':
        return dto.stem;
      case 'explanation':
        return dto.explanation ?? '';
      case 'correctAnswer':
        return JSON.stringify(dto.correctAnswer);
      case 'options':
        return JSON.stringify(dto.options ?? {});
      case 'source':
        return dto.source ?? '';
      default:
        return '';
    }
  };
  for (const field of issues) {
    const before = beforeValue(field);
    const after = sourceValue(field);
    if (after.trim() === '') {
      logs.push(
        repairLog(ctx, {
          questionId: row.id,
          externalId,
          field,
          before,
          after,
          sourceFile: indexRow.json_path,
          status: 'unresolved',
          message: '源 JSON 该字段也为空，未改动数据库'
        })
      );
      continue;
    }
    if (field === 'stem') updates['stem'] = dto.stem;
    else if (field === 'explanation') updates['explanation'] = dto.explanation ?? '';
    else if (field === 'correctAnswer') updates['correctAnswer'] = dto.correctAnswer;
    else if (field === 'options') updates['options'] = dto.options ?? null;
    else if (field === 'source') updates['source'] = dto.source ?? '';
    logs.push(
      repairLog(ctx, {
        questionId: row.id,
        externalId,
        field,
        before,
        after,
        sourceFile: indexRow.json_path,
        status: 'repaired',
        message: null
      })
    );
  }
  if (Object.keys(updates).length > 0) {
    const imageCount = countQuestionImages({
      stem: (updates['stem'] as string | undefined) ?? row.stem,
      options:
        (updates['options'] as Record<string, string> | null | undefined) ??
        parseOptionsSafe(row.options),
      material: row.material,
      explanation: (updates['explanation'] as string | undefined) ?? row.explanation
    });
    const repairedStem = updates['stem'] as string | undefined;
    ctx.orm
      .update(questions)
      .set({
        ...updates,
        // 回源修复题干后必须沿用 externalId 作为 fingerprintKey 重算指纹；
        // 否则该行会从「带 key 指纹」退化成普通指纹，内容和内容包不再一致。
        ...(repairedStem !== undefined
          ? { fingerprint: computeDtoFingerprint({ stem: repairedStem, fingerprintKey: externalId }) }
          : {}),
        hasImages: imageCount > 0,
        imageCount,
        updatedAt: Date.now()
      })
      .where(eq(questions.id, row.id))
      .run();
  }
  return logs;
}

/**
 * 回源校验/修复。
 * - questionId 指定时只查该题；否则扫描全库中「字段为空/答案越界」的题；
 * - repair=false 时只报告，不改库；
 * - 每条修复/未解决都写 question_repair_logs。
 */
export async function auditQuestions(
  ctx: DbContext,
  options: { questionId?: string | undefined; repair?: boolean | undefined; limit?: number | undefined } = {}
): Promise<SourceAuditResult> {
  const root = resolveSourceRoot(ctx);
  if (root === null) {
    return {
      checked: 0,
      issues: 0,
      repaired: 0,
      unresolved: 0,
      details: [],
      message: '未找到源题库目录，无法回源校验/修复'
    };
  }
  ensureSourceIndex(ctx);
  const catalog = readCatalog(root);
  const assets = new AssetStore(root);
  const limit = options.limit ?? 0;
  const rows = options.questionId !== undefined
    ? (ctx.raw
        .prepare('SELECT * FROM questions WHERE id = ?')
        .all(options.questionId) as DbQuestionRow[])
    : limit > 0
      ? (ctx.raw.prepare('SELECT * FROM questions ORDER BY created_at DESC LIMIT ?').all(limit) as DbQuestionRow[])
      : (ctx.raw.prepare('SELECT * FROM questions ORDER BY created_at DESC').all() as DbQuestionRow[]);

  const details: QuestionRepairInfo[] = [];
  let issues = 0;
  let repaired = 0;
  let unresolved = 0;
  for (const row of rows) {
    const rowIssues = detectIssues(row);
    if (rowIssues.length === 0) continue;
    issues += rowIssues.length;
    if (options.repair === false) {
      for (const field of rowIssues) {
        details.push({
          questionId: row.id,
          externalId: row.external_id,
          field,
          before: '',
          after: '',
          sourceFile: null,
          status: 'unresolved',
          message: '仅检测，未执行修复',
          repairedAt: Date.now()
        });
      }
      continue;
    }
    const logs = await repairQuestion(ctx, root, catalog, row, rowIssues, assets);
    for (const log of logs) {
      details.push(log);
      if (log.status === 'repaired') repaired += 1;
      else unresolved += 1;
    }
  }

  const message =
    issues === 0
      ? `已检查 ${rows.length} 道题，未发现空题干/空解析/答案越界`
      : `发现 ${issues} 个字段问题：已修复 ${repaired} 个，未解决 ${unresolved} 个`;
  return { checked: rows.length, issues, repaired, unresolved, details, message };
}

/** 题目详情打开时的轻量校验：只有发现空字段/答案越界才建立索引并回源修复 */
export async function repairQuestionIfNeeded(
  ctx: DbContext,
  questionId: string
): Promise<SourceAuditResult | null> {
  const row = ctx.raw.prepare('SELECT * FROM questions WHERE id = ?').get(questionId) as
    | DbQuestionRow
    | undefined;
  if (row === undefined) return null;
  if (detectIssues(row).length === 0) return null;
  try {
    return await auditQuestions(ctx, { questionId, repair: true });
  } catch (error) {
    // 源目录未配置 / catalog 损坏 / 源 JSON 不可读：详情页仍要能打开，
    // 只把「无法回源」作为提示返回，不把整个 question:detail 打成 IPC 错误。
    return {
      checked: 1,
      issues: 1,
      repaired: 0,
      unresolved: 1,
      details: [],
      message: `回源校验失败：${error instanceof Error ? error.message : String(error)}`
    };
  }
}

/* ============================== 试卷完整性 / PDF ============================== */

function catalogPaperFor(ctx: DbContext, paperId: string): CatalogPaper | null {
  const root = resolveSourceRoot(ctx);
  if (root === null) return null;
  const catalog = readCatalog(root);
  const direct = /^fenbi-xingce-(\d+)$/.exec(paperId);
  if (direct !== null) {
    const id = Number(direct[1]);
    return catalog.papers.find((p) => p.paperId === id) ?? null;
  }
  const row = ctx.orm.select().from(papers).where(eq(papers.id, paperId)).all()[0];
  if (row === undefined) return null;
  return catalog.papers.find((p) => p.source === row.source) ?? null;
}

interface PaperFieldRepairResult {
  checked: number;
  issues: number;
  repaired: number;
  unresolved: number;
  message: string | null;
}

/**
 * 整卷逐题字段校验：卷面题目缺题干/答案/解析/选项或答案越界时，按 external_id 回源修复。
 * 只做「检测 + 回源」；正常卷不会读取源 JSON（detectIssues 为空直接返回）。
 */
async function repairPaperQuestionFields(
  ctx: DbContext,
  paperId: string
): Promise<PaperFieldRepairResult> {
  const rows = ctx.raw
    .prepare(
      `SELECT q.* FROM paper_questions pq
       JOIN questions q ON q.id = pq.question_id
       WHERE pq.paper_id = ?
       ORDER BY pq.section_index, pq.question_number`
    )
    .all(paperId) as DbQuestionRow[];
  const issueRows = rows
    .map((row) => ({ row, issues: detectIssues(row) }))
    .filter((item) => item.issues.length > 0);
  const issueCount = issueRows.reduce((sum, item) => sum + item.issues.length, 0);
  if (issueRows.length === 0) {
    return { checked: rows.length, issues: 0, repaired: 0, unresolved: 0, message: null };
  }

  const root = resolveSourceRoot(ctx);
  if (root === null) {
    for (const { row, issues } of issueRows) {
      for (const field of issues) {
        repairLog(ctx, {
          questionId: row.id,
          externalId: row.external_id,
          field,
          before: '',
          after: '',
          sourceFile: null,
          status: 'unresolved',
          message: '源题库目录未配置，无法按题目唯一 id 回源修复'
        });
      }
    }
    return {
      checked: rows.length,
      issues: issueCount,
      repaired: 0,
      unresolved: issueCount,
      message: `发现 ${issueCount} 个字段问题，但源题库目录未配置，无法回源修复`
    };
  }

  let catalog: SourceCatalog;
  try {
    ensureSourceIndex(ctx);
    catalog = readCatalog(root);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    for (const { row, issues } of issueRows) {
      for (const field of issues) {
        repairLog(ctx, {
          questionId: row.id,
          externalId: row.external_id,
          field,
          before: '',
          after: '',
          sourceFile: null,
          status: 'unresolved',
          message: `源题库索引/catalog.json 不可用：${reason}`
        });
      }
    }
    return {
      checked: rows.length,
      issues: issueCount,
      repaired: 0,
      unresolved: issueCount,
      message: `源题库索引/catalog.json 不可用，无法回源修复：${reason}`
    };
  }

  const assets = new AssetStore(root);
  let repaired = 0;
  let unresolved = 0;
  for (const { row, issues } of issueRows) {
    const logs = await repairQuestion(ctx, root, catalog, row, issues, assets);
    for (const log of logs) {
      if (log.status === 'repaired') repaired += 1;
      else unresolved += 1;
    }
  }
  const message =
    repaired > 0
      ? `已按源数据校验/修复 ${repaired} 个字段${unresolved > 0 ? `，${unresolved} 个未解决` : ''}`
      : `发现 ${issueCount} 个字段问题，源数据缺失或为空，未能修复`;
  return { checked: rows.length, issues: issueCount, repaired, unresolved, message };
}

/** 只读检查卷内题目字段；不写库、不建索引、不回源下载。 */
export function inspectPaperQuestionFields(
  ctx: DbContext,
  paperId: string
): { checked: number; issues: number; message: string | null } {
  const rows = ctx.raw
    .prepare(
      `SELECT q.* FROM paper_questions pq
       JOIN questions q ON q.id = pq.question_id
       WHERE pq.paper_id = ?`
    )
    .all(paperId) as DbQuestionRow[];
  const issues = rows.reduce((sum, row) => sum + detectIssues(row).length, 0);
  return {
    checked: rows.length,
    issues,
    message:
      issues > 0
        ? `发现 ${issues} 个字段问题（空题干/空解析/答案或选项异常），开始练习时会尝试按源数据修复`
        : null
  };
}

/**
 * 试卷完整性：卷面题量 > 已关联题位时，从源 JSON 补回缺失题目并重建链接。
 * 返回实际补回数量；源不可用时给出明确中文原因（不猜测）。
 */
export async function ensurePaperIntegrity(
  ctx: DbContext,
  paperId: string
): Promise<{ expected: number; linked: number; repaired: number; message: string | null }> {
  const paperRow = ctx.orm.select().from(papers).where(eq(papers.id, paperId)).all()[0];
  if (paperRow === undefined) {
    return { expected: 0, linked: 0, repaired: 0, message: '试卷不存在' };
  }
  const linkedRows = ctx.raw
    .prepare('SELECT COUNT(*) AS c FROM paper_questions WHERE paper_id = ?')
    .get(paperId) as { c: number };
  const expected = paperRow.questionCount;
  if (linkedRows.c >= expected) {
    // 题位齐全时仍要逐题校验字段：空题干/空解析/答案越界同样会让整卷练习出现坏题。
    const fieldRepair = await repairPaperQuestionFields(ctx, paperId);
    return {
      expected,
      linked: linkedRows.c,
      repaired: fieldRepair.repaired,
      message: fieldRepair.message
    };
  }
  const root = resolveSourceRoot(ctx);
  if (root === null) {
    return {
      expected,
      linked: linkedRows.c,
      repaired: 0,
      message: '源题库目录未配置，无法补回缺失题目'
    };
  }
  const catalogPaper = catalogPaperFor(ctx, paperId);
  if (catalogPaper === null) {
    return {
      expected,
      linked: linkedRows.c,
      repaired: 0,
      message: '源 catalog.json 中没有这套卷，无法补回缺失题目'
    };
  }
  const linkedExternal = ctx.raw
    .prepare(
      `SELECT q.external_id AS external_id FROM paper_questions pq
       JOIN questions q ON q.id = pq.question_id
       WHERE pq.paper_id = ?`
    )
    .all(paperId) as Array<{ external_id: string | null }>;
  const linkedSet = new Set(
    linkedExternal
      .map((r) => r.external_id)
      .filter((v): v is string => v !== null && v !== '')
  );
  const missing = catalogPaper.questionIds
    .map((id) => String(id))
    .filter((id) => !linkedSet.has(id));
  if (missing.length === 0) {
    return {
      expected,
      linked: linkedRows.c,
      repaired: 0,
      message: '题量不一致，但源卷中的题目 id 都已关联；请检查是否有重复链接'
    };
  }
  const jsonFile = jsonPathOf(root, catalogPaper);
  if (!existsSync(jsonFile)) {
    return {
      expected,
      linked: linkedRows.c,
      repaired: 0,
      message: `源 JSON 不存在：${jsonFile}`
    };
  }
  const assets = new AssetStore(root);
  const { dtos } = await buildPaperDtos(root, catalogPaper, assets);
  const missingSet = new Set(missing);
  const missingDtos = dtos.filter((dto) => missingSet.has(String(dto.externalId)));
  const summary = executeImport(ctx, missingDtos, 'skip', null, true, {
    sourceFile: `source-library:${catalogPaper.folder}/${String(catalogPaper.pdfFile).replace(/\.pdf$/i, '')}.json`,
    format: 'json'
  });
  if (summary.failed.length > 0) {
    return {
      expected,
      linked: linkedRows.c,
      repaired: 0,
      message: `补回题目失败：${summary.failed.map((f) => f.reason).join('；')}`
    };
  }
  const allRows = ctx.orm
    .select({ id: questions.id, externalId: questions.externalId })
    .from(questions)
    .where(inArray(questions.externalId, catalogPaper.questionIds.map((id) => String(id))))
    .all();
  const byExternal = new Map(
    allRows
      .filter((row): row is { id: string; externalId: string } => row.externalId !== null)
      .map((row) => [row.externalId, row.id])
  );
  upsertPaper(ctx, catalogPaper, byExternal, root);
  const after = ctx.raw
    .prepare('SELECT COUNT(*) AS c FROM paper_questions WHERE paper_id = ?')
    .get(paperId) as { c: number };
  const fieldRepair = await repairPaperQuestionFields(ctx, paperId);
  const linkRepaired = after.c - linkedRows.c;
  return {
    expected,
    linked: after.c,
    repaired: linkRepaired + fieldRepair.repaired,
    message:
      after.c >= expected
        ? fieldRepair.message
        : `补回后仍缺 ${expected - after.c} 题${fieldRepair.message !== null ? `；${fieldRepair.message}` : ''}`
  };
}

/** 原卷 PDF 入口：优先使用内容包资产库，其次任意内置内容包，最后当前源题库目录 */
export function resolvePaperPdf(ctx: DbContext, paperId: string): string | null {
  const row = ctx.orm.select().from(papers).where(eq(papers.id, paperId)).all()[0];
  if (row === undefined || row.pdfFile === null || row.pdfFile.trim() === '') return null;
  const pdfFile = row.pdfFile.trim();
  // 只允许 PDF 扩展名；内容包可以伪造 pdfFile 指向包内 .exe 等可执行文件，
  // shell.openPath 会用系统默认程序执行，必须在打开前按扩展名与目录包含关系拦截。
  if (!pdfFile.toLowerCase().endsWith('.pdf') || pdfFile.includes('\0')) return null;
  const normalized = pdfFile.replace(/\\/g, '/');
  const isSafeRelative = (value: string): boolean =>
    !path.isAbsolute(value) && !value.split(/[\\/]/).includes('..');
  const within = (root: string, candidate: string): boolean => {
    const rel = path.relative(path.resolve(root), path.resolve(candidate));
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  };

  // 本地/仓库导入包：PDF 已复制到 userData/content-assets/<packId>/ 下
  const contentAssetsRoot = path.join(app.getPath('userData'), 'content-assets');
  if (normalized.startsWith('content-assets/')) {
    const candidate = path.join(app.getPath('userData'), ...normalized.split('/'));
    return within(contentAssetsRoot, candidate) && existsSync(candidate) ? candidate : null;
  }

  // 内置包：内容包里存的是包内相对路径（pdf/xxx.pdf）。必须搜索**全部**包，
  // 旧实现只看题量最大的包，申论（较小包）的原卷 PDF 永远打不开。
  if (isSafeRelative(normalized)) {
    for (const bundled of listBundledPackDirs()) {
      const candidate = path.join(bundled, ...normalized.split('/'));
      if (within(bundled, candidate) && existsSync(candidate)) return candidate;
    }
  }

  const root = resolveSourceRoot(ctx);
  if (root !== null) {
    const catalogPaper = catalogPaperFor(ctx, paperId);
    if (catalogPaper !== null && isSafeRelative(catalogPaper.pdfFile)) {
      const candidate = pdfPathOf(root, catalogPaper);
      if (within(root, candidate) && existsSync(candidate)) return candidate;
      // 旧库可能保存了绝对路径：只有它仍位于**当前**源题库目录内才接受，
      // 换根目录后不会再打开旧目录里的过期 PDF。
      const absolute = path.resolve(pdfFile);
      if (path.isAbsolute(pdfFile) && within(root, absolute) && existsSync(absolute)) {
        return absolute;
      }
    }
  }
  // 兼容旧库：没有 catalog 归属时，绝对路径必须位于当前源题库根（或内容资产库）内。
  if (path.isAbsolute(pdfFile)) {
    if (root !== null && within(root, pdfFile) && existsSync(pdfFile)) return pdfFile;
    if (within(contentAssetsRoot, pdfFile) && existsSync(pdfFile)) return pdfFile;
  }
  return null;
}

/** 读取某题的修复记录（题目详情展示「来自源数据校验/修复」提示） */
export function latestRepairLogs(ctx: DbContext, questionId: string, limit = 5): QuestionRepairInfo[] {
  const rows = ctx.raw
    .prepare(
      `SELECT question_id, external_id, field, before_value, after_value, source_file, status, message, repaired_at
       FROM question_repair_logs WHERE question_id = ? ORDER BY repaired_at DESC LIMIT ?`
    )
    .all(questionId, limit) as Array<{
    question_id: string;
    external_id: string | null;
    field: string;
    before_value: string | null;
    after_value: string | null;
    source_file: string | null;
    status: string;
    message: string | null;
    repaired_at: number;
  }>;
  return rows.map((row) => ({
    questionId: row.question_id,
    externalId: row.external_id,
    field: row.field,
    before: row.before_value ?? '',
    after: row.after_value ?? '',
    sourceFile: row.source_file,
    status: row.status === 'unresolved' ? 'unresolved' : 'repaired',
    message: row.message,
    repairedAt: row.repaired_at
  }));
}
