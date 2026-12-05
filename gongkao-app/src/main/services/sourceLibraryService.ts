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
 * - 图片下载到 %APPDATA%/公考小究/source-assets 并以 data URI 内嵌，保证离线可用；
 * - 导入失败按套卷汇总，单套失败不影响其他套卷；失败原因直接展示中文。
 */
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { eq, inArray } from 'drizzle-orm';
import { app } from 'electron';
import type {
  ContentPackPaper,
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
  SourceLibraryStats,
  SourcePaperStatus
} from '@shared/types';
import type { DbContext } from '@main/db/client';
import { paperQuestions, papers, questions } from '@main/db/schema';
import { listBundledPackDirs } from './contentPackService';
import { computeDtoFingerprint } from './fingerprint';
import { countQuestionImages } from './imageStats';
import { executeImport } from './importer';
import {
  buildSourcePoolSegments,
  sampleSourceSegments,
  type SelectedSourceEntry,
  type SourcePoolSegment
} from './sourcePoolSampler';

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
  questionIds: Array<number | string>;
  folder: string;
  /**
   * 源 JSON 文件名（相对 `folder`）。当前源题库布局的唯一文件字段。
   * 兼容旧 catalog：旧数据没有 jsonFile，用 pdfFile 去掉 .pdf 推导。
   */
  jsonFile?: string | undefined;
  /**
   * 原卷 PDF 文件名。只有文件真实存在时才写入；缺失时**必须**从 catalog 删除，
   * 不能留悬空路径——否则 pdfAvailable 永远 false，verify:source 也无法区分
   * 「本来就没有 PDF」和「PDF 丢了」。
   */
  pdfFile?: string | undefined;
  category?: string | undefined;
  subCategory?: string | undefined;
  categories?: string[] | undefined;
  subCategories?: string[] | undefined;
  recommended?: boolean | undefined;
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
  // 直接双击 win-unpacked\公考小究.exe 时 cwd 是 win-unpacked，向上两级才是项目根目录；
  // 从 exe 所在目录 / cwd 逐级向上找，避免「只有通过启动器打开才看得到 7,474 套」。
  const starts = new Set<string>([process.cwd()]);
  try {
    starts.add(path.dirname(app.getPath('exe')));
  } catch {
    // Node 测试环境没有 electron.app
  }
  for (const start of starts) {
    let dir = path.resolve(start);
    for (let depth = 0; depth < 5; depth += 1) {
      candidates.push(path.join(dir, '历年试卷', '题库'), path.join(dir, '题库'));
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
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
  catalogCache.clear();
  overviewCache.clear();
  ctx.raw.prepare('DELETE FROM source_question_index').run();
  ctx.raw.prepare('DELETE FROM app_kv WHERE key IN (?, ?)').run(INDEX_TIME_KEY, INDEX_COMPLETE_KEY);
  return normalized;
}

const catalogCache = new Map<string, { key: string; catalog: SourceCatalog }>();
/**
 * 源题库概览缓存：7,474 套卷的 stat + 对象构建约 1 秒，PapersPage 每次进入都会调用。
 * 缓存按「catalog 文件 mtime + 已入库签名」失效；只保留少量根目录，避免无限增长。
 */
const overviewCache = new Map<string, { key: string; overview: SourceLibraryOverview }>();
const OVERVIEW_CACHE_LIMIT = 4;

function importedSignature(imported: Map<string, ImportedPaperRow>): string {
  let linked = 0;
  for (const row of imported.values()) linked += row.linked;
  return `${imported.size}:${linked}`;
}

function readCatalog(root: string): SourceCatalog {
  const file = path.join(root, 'catalog.json');
  const st = statSync(file);
  const key = `${path.resolve(root)}|${st.size}|${st.mtimeMs}`;
  const cached = catalogCache.get(path.resolve(root));
  if (cached !== undefined && cached.key === key) return cached.catalog;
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
  catalogCache.set(path.resolve(root), { key, catalog });
  return catalog;
}

function sourcePaperPath(root: string, paper: CatalogPaper, file: string): string {
  const base = path.resolve(root);
  const resolved = path.resolve(base, String(paper.folder ?? ''), file);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    throw new Error(`catalog.json 试卷路径越界：${String(paper.folder)}/${file}`);
  }
  return resolved;
}

function normalizeSourcePath(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

/**
 * 一次递归列出源目录文件，供总览判断 jsonAvailable / pdfAvailable。
 * 旧实现每套卷做 2 次 existsSync（7,474 套 = 约 1.5 万次系统调用，实测约 443ms）；
 * 一次遍历约 18,700 个文件只要约 123ms。目录读失败时返回 null，调用方回退到 existsSync。
 */
function collectSourceFiles(root: string): Set<string> | null {
  const files = new Set<string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() || entry.isSymbolicLink()) {
        files.add(normalizeSourcePath(path.resolve(full)));
      }
    }
  };
  try {
    walk(path.resolve(root));
    return files;
  } catch (error) {
    console.warn('[source] 目录遍历失败，回退到逐卷 existsSync:', error);
    return null;
  }
}

function jsonFileNameOf(paper: CatalogPaper): string {
  const declared = typeof paper.jsonFile === 'string' ? paper.jsonFile.trim() : '';
  if (declared !== '') return declared;
  // 旧 catalog 兼容：pdfFile 曾同时充当 JSON 基名。
  return String(paper.pdfFile ?? '').replace(/\.pdf$/i, '.json');
}

function jsonPathOf(root: string, paper: CatalogPaper): string {
  return sourcePaperPath(root, paper, jsonFileNameOf(paper));
}

function pdfPathOf(root: string, paper: CatalogPaper): string | null {
  const pdfFile = typeof paper.pdfFile === 'string' ? paper.pdfFile.trim() : '';
  return pdfFile === '' ? null : sourcePaperPath(root, paper, pdfFile);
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
  // 概览缓存键：catalog 文件变化或试卷入库状态变化时失效。
  let catalogKey = '';
  try {
    const catalogStat = statSync(path.join(root, 'catalog.json'));
    catalogKey = `${path.resolve(root)}|${catalogStat.size}|${catalogStat.mtimeMs}|${importedSignature(imported)}`;
  } catch {
    catalogKey = '';
  }
  if (catalogKey !== '') {
    const cached = overviewCache.get(path.resolve(root));
    if (cached !== undefined && cached.key === catalogKey) return cached.overview;
  }
  const unique = new Set<number>();
  let totalQuestionSlots = 0;
  const groups = new Map<string, SourceLibraryGroup>();
  const regions = new Set<string>();
  const papersOut: SourceLibraryPaper[] = [];
  const sourceFiles = collectSourceFiles(root);
  const fileExists = (file: string): boolean =>
    sourceFiles === null
      ? existsSync(file)
      : sourceFiles.has(normalizeSourcePath(path.resolve(file)));

  for (const paper of catalog.papers) {
    totalQuestionSlots += paper.questionIds.length;
    for (const id of paper.questionIds) unique.add(Number(id));
    const id = sourcePaperDbId(paper.paperId);
    const importedRow = imported.get(id) ?? imported.get(`source:${paper.source}`);
    const jsonAvailable = fileExists(jsonPathOf(root, paper));
    const pdfPath = pdfPathOf(root, paper);
    const pdfAvailable = pdfPath !== null && fileExists(pdfPath);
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
      rawName: paper.source,
      year: paper.year,
      group: paper.group,
      region: paper.region,
      variant: paper.variant,
      difficulty: paper.difficulty,
      questionCount: paper.questionCount,
      // 列表/对话框不需要章节明细；试卷详情按需走 paper:detail，避免每次传输 5MB 章节描述。
      chapters: [],
      folder: '',
      pdfFile: paper.pdfFile ?? '',
      jsonAvailable,
      pdfAvailable,
      imported: status === 'imported',
      linkedCount: importedRow?.linked ?? 0,
      status,
      ...(paper.category === undefined ? {} : { category: paper.category }),
      ...(paper.subCategory === undefined || paper.subCategory === '' ? {} : { subCategory: paper.subCategory }),
      ...(paper.categories === undefined ? {} : { categories: paper.categories }),
      ...(paper.subCategories === undefined ? {} : { subCategories: paper.subCategories }),
      ...(paper.recommended === undefined ? {} : { recommended: paper.recommended })
    });
  }

  const overview: SourceLibraryOverview = {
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
  if (catalogKey !== '') {
    if (overviewCache.size >= OVERVIEW_CACHE_LIMIT) overviewCache.clear();
    overviewCache.set(path.resolve(root), { key: catalogKey, overview });
  }
  return overview;
}

/**
 * 轻量统计：只返回数量，不构建 / 不传输 7,474 套试卷明细。
 * 组卷、快速练习等对话框只需要「历年试卷 N 套」，避免一次打开弹窗就分配 8MB。
 */
export function getSourceLibraryStats(ctx: DbContext): SourceLibraryStats {
  const empty: SourceLibraryStats = {
    available: false,
    totalPapers: 0,
    importedPapers: 0,
    optionalPapers: 0,
    totalQuestionSlots: 0,
    uniqueQuestions: 0
  };
  const root = resolveSourceRoot(ctx);
  if (root === null) return empty;
  let catalog: SourceCatalog;
  try {
    catalog = readCatalog(root);
  } catch {
    return empty;
  }
  const imported = importedPaperMap(ctx);
  const unique = new Set<number>();
  let totalQuestionSlots = 0;
  let importedPapers = 0;
  for (const paper of catalog.papers) {
    totalQuestionSlots += paper.questionIds.length;
    for (const id of paper.questionIds) unique.add(Number(id));
    const id = sourcePaperDbId(paper.paperId);
    if (imported.get(id) !== undefined || imported.get(`source:${paper.source}`) !== undefined) {
      importedPapers += 1;
    }
  }
  const totalPapers = catalog.papers.length;
  return {
    available: true,
    totalPapers,
    importedPapers,
    optionalPapers: totalPapers - importedPapers,
    totalQuestionSlots,
    uniqueQuestions: unique.size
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
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

function stripIpv6Brackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function isPrivateIpv4(address: string): boolean {
  const parts = address.split('.').map((part) => Number.parseInt(part, 10));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }
  const [a = 0, b = 0] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function isPrivateIpv6(address: string): boolean {
  const value = stripIpv6Brackets(address).toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(value);
  if (mapped !== null) return isPrivateIpv4(mapped[1] ?? '');
  if (value === '::' || value === '::1') return true;
  const first = value.split(':')[0] ?? '';
  if (first.startsWith('fc') || first.startsWith('fd')) return true;
  // fe80::/10：fe80 - febf
  if (/^fe[89ab]/.test(first)) return true;
  if (first.startsWith('ff')) return true;
  return false;
}

/** 供单测使用：不依赖 DNS 的纯地址判断。 */
export function isPrivateNetworkAddress(address: string): boolean {
  const value = stripIpv6Brackets(address.trim());
  const version = isIP(value);
  if (version === 4) return isPrivateIpv4(value);
  if (version === 6) return isPrivateIpv6(value);
  return false;
}

async function assertSafeImageUrl(url: string): Promise<URL> {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`图片地址协议不允许：${url}`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error(`图片地址不允许携带用户名/密码：${url}`);
  }
  const host = stripIpv6Brackets(parsed.hostname).toLowerCase().replace(/\.$/, '');
  if (isIP(host) !== 0) {
    if (isPrivateNetworkAddress(host)) {
      throw new Error(`图片地址指向本机/内网，已拒绝：${url}`);
    }
    return parsed;
  }
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === 'metadata.google.internal'
  ) {
    throw new Error(`图片地址指向本机/内网，已拒绝：${url}`);
  }
  let resolved: Array<{ address: string }>;
  try {
    resolved = await lookup(host, { all: true, verbatim: true });
  } catch (error) {
    throw new Error(
      `图片域名解析失败：${url}（${error instanceof Error ? error.message : String(error)}）`
    );
  }
  if (resolved.length === 0) throw new Error(`图片域名没有可用地址：${url}`);
  if (resolved.some((item) => isPrivateNetworkAddress(item.address))) {
    throw new Error(`图片域名解析到本机/内网，已拒绝：${url}`);
  }
  return parsed;
}

async function readBodyWithLimit(
  response: Response,
  controller: AbortController
): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (reader === undefined) {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length === 0) throw new Error('响应为空');
    if (bytes.length > MAX_IMAGE_BYTES) {
      throw new Error(`图片超过 ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)}MB 上限`);
    }
    return bytes;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > MAX_IMAGE_BYTES) {
        controller.abort();
        throw new Error(`图片超过 ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)}MB 上限`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) throw new Error('响应为空');
  return Buffer.concat(chunks);
}

const MAX_IMAGE_REDIRECTS = 5;

async function downloadImage(
  url: string,
  attempt = 1,
  timeoutMs: number = SOURCE_IMAGE_TIMEOUT_MS
): Promise<{ bytes: Buffer; contentType: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let current = url;
    for (let hop = 0; hop <= MAX_IMAGE_REDIRECTS; hop += 1) {
      const safeUrl = await assertSafeImageUrl(current);
      const res = await fetch(safeUrl.toString(), {
        headers: {
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140 Safari/537.36',
          referer: 'https://www.fenbi.com/'
        },
        redirect: 'manual',
        signal: controller.signal
      });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (location === null || location.trim() === '') {
          throw new Error(`图片重定向缺少 Location：${current}`);
        }
        current = new URL(location, safeUrl).toString();
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const declaredLength = Number.parseInt(res.headers.get('content-length') ?? '0', 10);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_IMAGE_BYTES) {
        throw new Error(`图片超过 ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)}MB 上限`);
      }
      const bytes = await readBodyWithLimit(res, controller);
      return { bytes, contentType: res.headers.get('content-type') ?? '' };
    }
    throw new Error(`图片重定向次数超过 ${MAX_IMAGE_REDIRECTS} 次：${url}`);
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

/**
 * 运行期图片缓存目录：必须在源题库目录之外。
 * 源目录（历年试卷/）是只读真源，应用运行期不能往里面写任何文件。
 * 旧版把图片写在 历年试卷/题库/.build/assets；这里只读兼容旧缓存，新图写到
 * %APPDATA%/公考小究/source-assets（可用 GONGKAO_ASSET_CACHE_DIR 覆盖）。
 */
function resolveAssetWriteDir(): string {
  const override = process.env['GONGKAO_ASSET_CACHE_DIR'];
  if (override !== undefined && override.trim() !== '') return path.resolve(override);
  const userData = app.getPath('userData');
  const base =
    typeof userData === 'string' && userData.trim() !== ''
      ? userData
      : path.join(process.cwd(), '.cache');
  return path.join(base, 'source-assets');
}

interface CachedAssetEntry extends AssetEntry {
  /** 该文件实际所在目录（可能是旧只读缓存目录） */
  dir: string;
}

/** 图片缓存：新图写 userData/source-assets；旧 .build/assets 只读复用，绝不回写源目录 */
class AssetStore {
  private readonly dir: string;
  private readonly indexPath: string;
  private readonly byUrl: Map<string, CachedAssetEntry>;
  private readonly timeoutMs: number;

  constructor(root: string, timeoutMs: number = SOURCE_IMAGE_TIMEOUT_MS) {
    this.timeoutMs = timeoutMs;
    this.dir = resolveAssetWriteDir();
    this.indexPath = path.join(this.dir, 'index.json');
    this.byUrl = new Map();

    const legacyDirs = [
      path.join(root, '.build', 'assets'),
      path.join(path.dirname(root), '.build', 'assets')
    ].filter((value, index, all) => all.indexOf(value) === index);

    const loadIndex = (dir: string, writable: boolean): void => {
      const indexPath = path.join(dir, 'index.json');
      if (!existsSync(indexPath)) return;
      try {
        const list = JSON.parse(readFileSync(indexPath, 'utf8')) as AssetEntry[];
        for (const entry of list) {
          if (this.byUrl.has(entry.url)) continue;
          if (!existsSync(path.join(dir, entry.file))) continue;
          this.byUrl.set(entry.url, { ...entry, dir: writable ? this.dir : dir });
        }
      } catch {
        // 坏索引不阻断导入：后续按 URL 重新下载
      }
    };

    // 新缓存优先；旧缓存只读兼容。旧索引可能很大，但只解析一次。
    loadIndex(this.dir, true);
    for (const dir of legacyDirs) loadIndex(dir, false);
  }

  private save(): void {
    mkdirSync(this.dir, { recursive: true });
    const sorted = [...this.byUrl.values()]
      .map(({ url, file, type, size, sha256 }) => ({ url, file, type, size, sha256 }))
      .sort((a, b) => a.url.localeCompare(b.url));
    writeFileSync(this.indexPath, JSON.stringify(sorted, null, 2) + '\n', 'utf8');
  }

  async ensure(urls: readonly string[]): Promise<void> {
    // 索引里有记录 ≠ 文件还在：用户清理 .build/assets 或复制目录后，必须重新下载，
    // 否则 dataUri() 会在导入中途才抛「图片未缓存」，整批导入失败。
    const todo = [...new Set(urls)].filter((url) => {
      const entry = this.byUrl.get(url);
      if (entry === undefined) return true;
      if (!existsSync(path.join(entry.dir, entry.file))) {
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
        this.byUrl.set(url, { url, file, type, size: bytes.length, sha256, dir: this.dir });
      }
    });
    await Promise.all(workers);
    if (todo.length > 0) this.save();
  }

  dataUri(url: string): string {
    const entry = this.byUrl.get(url);
    if (entry === undefined) throw new Error(`图片未缓存：${url}`);
    const bytes = readFileSync(path.join(entry.dir, entry.file));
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
  if (name.includes('数量') || name.includes('数理')) return 'quantitative';
  if (name.includes('判断')) return 'judgment';
  if (name.includes('资料') || name.includes('综合分析')) return 'data_analysis';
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
  label?: string;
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
  solutions: {
    solutions: SourceQuestion[];
    materials?: SourceMaterial[];
    /** 粉笔「导语母题」→ 真正小题 id 的映射；母题本身不是可作答题目。 */
    q2subQuestionIds?: Record<string, number[] | undefined>;
  };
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
  assets: AssetStore,
  onlyExternalIds?: ReadonlySet<string>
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
    if (onlyExternalIds !== undefined && !onlyExternalIds.has(String(question.id))) continue;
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
    if (onlyExternalIds !== undefined && !onlyExternalIds.has(externalId)) continue;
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
  if (onlyExternalIds === undefined && dtos.length !== paper.questionCount) {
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
  root: string,
  paperDbId: string = sourcePaperDbId(paper.paperId)
): number {
  // source 有唯一索引：同一套卷可能已由内容包/旧版题库以另一个 db id 入库
  // （例如 catalog 里两条重复 source 的不同 paperId）。复用已有 source 行，
  // 否则 INSERT 会撞唯一约束、整卷导入失败。
  const sourceOwner = ctx.raw.prepare('SELECT id FROM papers WHERE source = ?').get(paper.source) as
    | { id: string }
    | undefined;
  const id =
    sourceOwner !== undefined && sourceOwner.id !== paperDbId ? sourceOwner.id : paperDbId;
  if (id !== paperDbId) {
    console.warn(`[source] 试卷 ${paperDbId} 复用同 source 的已有行 ${id}`);
  }
  const now = Date.now();
  // 保存**相对路径**：换源题库根目录后仍能按新根解析；绝对路径会在移动目录后
  // 指向旧位置（resolvePaperPdf 也不再接受当前根之外的绝对路径）。
  const absolutePdf = pdfPathOf(root, paper);
  const relativePdf =
    absolutePdf !== null &&
    existsSync(absolutePdf) &&
    !path.isAbsolute(paper.pdfFile ?? '')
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
      sourceFile: `source-library:${paper.folder}/${jsonFileNameOf(paper)}`,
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
  const pageSize = options.questionId !== undefined ? 1 : Math.min(500, limit > 0 ? limit : 500);
  const rowsForPage = (offset: number): DbQuestionRow[] => {
    if (options.questionId !== undefined) {
      return ctx.raw
        .prepare('SELECT * FROM questions WHERE id = ?')
        .all(options.questionId) as DbQuestionRow[];
    }
    return ctx.raw
      .prepare('SELECT * FROM questions ORDER BY created_at DESC LIMIT ? OFFSET ?')
      .all(pageSize, offset) as DbQuestionRow[];
  };

  const details: QuestionRepairInfo[] = [];
  let issues = 0;
  let repaired = 0;
  let unresolved = 0;
  let checked = 0;
  let offset = 0;
  while (true) {
    const rows = rowsForPage(offset);
    if (rows.length === 0) break;
    checked += rows.length;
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
    if (options.questionId !== undefined) break;
    if (limit > 0 && checked >= limit) break;
    offset += rows.length;
    // 让出事件循环，避免 8 万题全量审计时主进程长时间无响应。
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  const message =
    issues === 0
      ? `已检查 ${checked} 道题，未发现空题干/空解析/答案越界`
      : `发现 ${issues} 个字段问题：已修复 ${repaired} 个，未解决 ${unresolved} 个`;
  return { checked, issues, repaired, unresolved, details, message };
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
    sourceFile: `source-library:${catalogPaper.folder}/${jsonFileNameOf(catalogPaper)}`,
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
    const catalogPdf =
      typeof catalogPaper?.pdfFile === 'string' ? catalogPaper.pdfFile.trim() : '';
    if (catalogPaper !== null && catalogPdf !== '' && isSafeRelative(catalogPdf)) {
      const candidate = pdfPathOf(root, catalogPaper);
      if (candidate !== null && within(root, candidate) && existsSync(candidate)) return candidate;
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

/* ============================== 申论源 JSON（直接读取） ============================== */

export function shenlunSourcePaperDbId(paperId: number | string): string {
  return `fenbi-shenlun-${paperId}`;
}

/** 申论根目录：优先取行测根目录的同级「申论」，再按开发态路径回退。 */
function resolveShenlunRoot(_ctx: DbContext): string | null {
  const xingce = resolveSourceRoot(_ctx);
  if (xingce !== null) {
    const sibling = path.join(path.dirname(xingce), '申论');
    if (existsSync(path.join(sibling, 'catalog.json'))) return sibling;
  }
  const candidates: string[] = [];
  try {
    candidates.push(path.join(app.getAppPath(), '历年试卷', '题库', '申论'));
  } catch {
    // Node 测试环境没有 electron.app
  }
  candidates.push(
    path.join(process.cwd(), '历年试卷', '题库', '申论'),
    path.join(process.cwd(), 'gongkao-app', '历年试卷', '题库', '申论')
  );
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, 'catalog.json'))) return candidate;
  }
  return null;
}

/** 申论历年试卷列表：直接读 历年试卷/题库/申论/catalog.json（由源 JSON 生成）。 */
export function listShenlunSourcePapers(ctx: DbContext): ContentPackPaper[] {
  const root = resolveShenlunRoot(ctx);
  if (root === null) return [];
  let catalog: SourceCatalog;
  try {
    catalog = readCatalog(root);
  } catch (error) {
    console.warn('[shenlun-source] catalog unreadable:', error);
    return [];
  }
  return catalog.papers.map((paper) => ({
    id: shenlunSourcePaperDbId(paper.paperId),
    source: paper.source,
    year: paper.year,
    region: paper.region,
    examType: paper.group,
    variant: paper.variant,
    difficulty: paper.difficulty,
    questionCount: paper.questionCount,
    chapters: Array.isArray(paper.chapters) ? paper.chapters : [],
    pdfFile: paper.pdfFile ?? '',
    questionIds: paper.questionIds.map(String),
    ...(paper.category === undefined ? {} : { category: paper.category }),
    ...(paper.subCategory === undefined || paper.subCategory === '' ? {} : { subCategory: paper.subCategory }),
    ...(paper.categories === undefined ? {} : { categories: paper.categories }),
    ...(paper.subCategories === undefined ? {} : { subCategories: paper.subCategories }),
    ...(paper.recommended === undefined ? {} : { recommended: paper.recommended })
  }));
}

const SHENLUN_TYPE_META: Record<number, { module: QuestionImportDto['module']; subModule: string }> = {
  21: { module: 'shenlun_summary', subModule: '归纳概括' },
  22: { module: 'shenlun_analysis', subModule: '综合分析' },
  23: { module: 'shenlun_countermeasure', subModule: '提出对策' },
  24: { module: 'shenlun_practical_writing', subModule: '应用文写作' },
  25: { module: 'shenlun_essay', subModule: '文章写作' },
  26: { module: 'shenlun_analysis', subModule: '综合题' }
};

/**
 * 粉笔申论把「认真阅读给定资料，简要回答下面两题」这类导语也放进 `solutions`，
 * 并通过 `q2subQuestionIds` 指向真正的小题。导语本身没有参考答案/解析，
 * 不是一道可作答的题；若当独立题导入，会出现「卷面 6 题里第 1 题没有答案」，
 * 还把卷面题量抬高 1 题。这里统一识别并跳过。
 *
 * 判定必须同时满足「type=26（综合题）且该 id 在 q2subQuestionIds 中有非空子题列表」，
 * 不能只按 type=26 过滤：约 600 道没有子题的 type=26 是真实可作答的综合题。
 */
export function isShenlunParentPrompt(
  question: { id: number; type: number },
  subsMap: Record<string, number[] | undefined>
): boolean {
  if (Number(question.type) !== 26) return false;
  const subs = subsMap[String(question.id)];
  return Array.isArray(subs) && subs.length > 0;
}

const SHENLUN_ACCESSORY_TITLES: Record<string, string> = {
  demonstrate: '解析',
  zstz: '知识拓展',
  thought: '作答思路',
  process: '作答过程',
  method: '方法点拨',
  reference: '参考答案'
};

interface ShenlunQuestion extends Omit<SourceQuestion, 'correctAnswer'> {
  correctAnswer?: string | null;
}

async function buildShenlunDtos(
  root: string,
  paper: CatalogPaper,
  assets: AssetStore
): Promise<PaperBuildResult> {
  const file = jsonPathOf(root, paper);
  if (!existsSync(file)) throw new Error(`源 JSON 不存在：${file}`);
  const bundle = readSourceBundle(file);
  const solutions = bundle.solutions.solutions as unknown as ShenlunQuestion[];
  const subsMap = bundle.solutions.q2subQuestionIds ?? {};
  const answerable = solutions.filter((question) => {
    // 异常条目保留下来，交给下方循环抛出「缺少 id」而不是被静默过滤。
    if (question === null || typeof question !== 'object') return true;
    return !isShenlunParentPrompt(question, subsMap);
  });
  const parentPromptCount = solutions.length - answerable.length;
  // catalog 的 questionCount 只统计可作答小题；导语母题不计入卷面题量。
  if (answerable.length !== paper.questionCount) {
    throw new Error(
      `源题量不符：catalog=${paper.questionCount}，JSON=${answerable.length}` +
        (parentPromptCount > 0 ? `（另有 ${parentPromptCount} 道导语母题已跳过）` : '')
    );
  }
  const materials = bundle.solutions.materials ?? [];
  const materialsById = new Map(
    materials
      .filter((m) => m !== null && typeof m === 'object' && m.id !== undefined)
      .map((m) => [String(m.id), m])
  );

  // 先把整套卷的图片全部缓存；任何一张失败就让整套卷导入失败，不产生半套卷。
  const urls = new Set<string>();
  for (const material of materials) collectImageUrls(material.content ?? '', urls);
  for (const question of answerable) {
    collectImageUrls(question.content ?? '', urls);
    collectImageUrls(question.material ?? '', urls);
    collectImageUrls(question.solution ?? '', urls);
    for (const accessory of question.accessories ?? []) collectImageUrls(accessory.content ?? '', urls);
    for (const accessory of question.solutionAccessories ?? []) collectImageUrls(accessory.content ?? '', urls);
  }
  await assets.ensure([...urls]);

  const dtos: QuestionImportDto[] = [];
  const warnings: string[] = [];
  for (const question of answerable) {
    if (question === null || typeof question !== 'object' || typeof question.id !== 'number') {
      throw new Error('申论源 JSON 存在缺少 id 的题目');
    }
    const externalId = `shenlun-${question.id}`;
    const rawContent = typeof question.content === 'string' ? question.content : '';
    const markerIds = [...rawContent.matchAll(/\[materialid\](\d+)\[\/materialid\]/g)]
      .map((m) => m[1] ?? '')
      .filter((id) => id !== '');
    const cleanContent = rawContent.replace(/\[materialid\]\d+\[\/materialid\]/g, '');
    const stem = htmlToMarkdown(cleanContent, assets);
    if (stem.trim() === '') throw new Error(`题目 ${externalId} 题干为空`);
    const meta = SHENLUN_TYPE_META[Number(question.type)] ?? {
      module: 'shenlun_summary' as QuestionImportDto['module'],
      subModule: '申论'
    };

    let material = '';
    let groupId: string | undefined;
    const indexes = Array.isArray(question.materialIndexes) ? question.materialIndexes : [];
    let chosen: SourceMaterial[] = [];
    if (indexes.length > 0) {
      chosen = indexes
        .map((index) => materials[index])
        .filter((m): m is SourceMaterial => m !== undefined && m !== null);
    } else if (markerIds.length > 0) {
      chosen = markerIds
        .map((id) => materialsById.get(id))
        .filter((m): m is SourceMaterial => m !== undefined && m !== null);
    } else if (typeof question.material === 'string' && question.material.trim() !== '') {
      material = htmlToMarkdown(question.material, assets);
    } else {
      chosen = materials;
    }
    if (chosen.length > 0) {
      const parts: string[] = [];
      for (const item of chosen) {
        const md = htmlToMarkdown(item.content ?? '', assets);
        if (md !== '') parts.push(md);
        if (groupId === undefined && item.id !== undefined) groupId = `fenbi-material-${item.id}`;
      }
      material = parts.join('\n\n---\n\n');
    }

    const referenceAccessory = (question.solutionAccessories ?? []).find((a) => a.label === 'reference');
    let reference =
      referenceAccessory !== undefined && typeof referenceAccessory.content === 'string'
        ? htmlToMarkdown(referenceAccessory.content, assets)
        : '';
    if (reference === '' && typeof question.correctAnswer === 'string') {
      reference = htmlToMarkdown(question.correctAnswer, assets);
    }
    if (reference === '') reference = '（粉笔源数据未提供参考答案）';

    const explanationParts: string[] = [];
    for (const accessory of question.solutionAccessories ?? []) {
      if (accessory === null || typeof accessory !== 'object' || accessory.label === 'reference') continue;
      const md = htmlToMarkdown(accessory.content ?? '', assets);
      if (md === '') continue;
      const title = SHENLUN_ACCESSORY_TITLES[accessory.label ?? ''] ?? String(accessory.label ?? '解析');
      explanationParts.push(`### ${title}\n\n${md}`);
    }
    // 与内容包构建保持一致：`solution` 里可能只有解析（HTML），
    // 在没有其它解析 accessory 时用它兜底，不能因为含 `<p>` 就丢弃。
    if (
      explanationParts.length === 0 &&
      typeof question.solution === 'string' &&
      question.solution.trim() !== ''
    ) {
      const md = htmlToMarkdown(question.solution, assets);
      if (md !== '') explanationParts.push(`### 解析\n\n${md}`);
    }
    let explanation = explanationParts.join('\n\n');
    if (explanation.trim() === '') explanation = '（粉笔源数据未提供解析）';

    const imageCount =
      (stem.match(/data:image\//g)?.length ?? 0) +
      (material.match(/data:image\//g)?.length ?? 0) +
      (reference.match(/data:image\//g)?.length ?? 0) +
      (explanation.match(/data:image\//g)?.length ?? 0);
    dtos.push({
      type: 'essay',
      stem,
      correctAnswer: reference,
      explanation,
      module: meta.module,
      subModule: meta.subModule,
      difficulty: Math.min(5, Math.max(1, Math.ceil(((Number(question.difficulty) || 3) * 5) / 8))),
      source: paper.source,
      year: paper.year,
      region: paper.region,
      externalId,
      paperKey: paper.source,
      fingerprintKey: externalId,
      hasImages: imageCount > 0,
      imageCount,
      ...(material.trim() === '' ? {} : { material, ...(groupId === undefined ? {} : { groupId }) }),
      tags: ['申论', meta.subModule]
    });
    if (dtos.length % 200 === 0) warnings.push(`已转换 ${dtos.length} 题`);
  }
  return { dtos, warnings };
}

/**
 * 申论智能组卷：直接从本地源 JSON 按模块抽 5 题，只导入最终选中的题目。
 *
 * 与行测源组卷的差异：申论是主观题，按「每个模块 1 题」固定 5 题；
 * 不整卷导入、不提前铺满数据库；近 10 年优先，尽量避开做过的题（不足时才放宽）。
 */
export async function composeShenlunSourceQuestions(
  ctx: DbContext,
  config: SourceComposeConfig
): Promise<SourceComposeResult> {
  const requested = Object.entries(config.moduleCounts ?? {})
    .filter(([module, count]) => module.startsWith('shenlun_') && Number(count) > 0)
    .map(([module, count]) => [module, Math.max(0, Math.floor(Number(count)))] as const);
  const requestedTotal = requested.reduce((sum, [, count]) => sum + count, 0);
  if (
    requested.length !== 5 ||
    requestedTotal !== 5 ||
    requested.some(([, count]) => count !== 1)
  ) {
    throw new Error('申论智能组卷固定 5 题：5 个模块各 1 题，不能修改题量');
  }

  const root = resolveShenlunRoot(ctx);
  if (root === null) throw new Error('未找到申论源题库目录（历年试卷/题库/申论/catalog.json）');
  const catalog = readCatalog(root);
  const nowYear = new Date().getFullYear();
  const rng = seededRandom(config.seed);
  const candidates = catalog.papers
    .filter((paper) => paper.questionCount > 0)
    .filter((paper) => config.yearFrom === undefined || paper.year >= config.yearFrom)
    .map((paper) => {
      const age = Math.max(0, nowYear - paper.year);
      const weight = age <= 10 ? 12 - age : 1;
      return { paper, key: Math.pow(Math.max(rng(), Number.MIN_VALUE), 1 / weight) };
    })
    .sort((a, b) => b.key - a.key)
    .map((entry) => entry.paper);

  const recent =
    config.avoidDone === true
      ? new Set(
          (
            ctx.raw
              .prepare(
                `SELECT DISTINCT q.external_id AS id
                 FROM answer_records ar JOIN questions q ON q.id = ar.question_id
                 WHERE q.external_id IS NOT NULL`
              )
              .all() as Array<{ id: string }>
          ).map((row) => row.id)
        )
      : new Set<string>();

  const assets = new AssetStore(root);
  const dtosByPaper = new Map<number, QuestionImportDto[]>();
  const selected: QuestionImportDto[] = [];
  const selectedExternal = new Set<string>();
  const remaining = new Map(requested);

  const loadDtos = async (paperId: number, paper: CatalogPaper): Promise<QuestionImportDto[]> => {
    const cached = dtosByPaper.get(paperId);
    if (cached !== undefined) return cached;
    const { dtos } = await buildShenlunDtos(root, paper, assets);
    dtosByPaper.set(paperId, dtos);
    return dtos;
  };

  // 第一轮避开做过的题；仍不足时第二轮才放宽，符合“尽量避开、不绝对”的口径。
  for (const allowDone of [false, true]) {
    for (const paper of candidates) {
      if (remaining.size === 0) break;
      const dtos = await loadDtos(paper.paperId, paper);
      for (const dto of dtos) {
        const module = String(dto.module);
        const need = remaining.get(module) ?? 0;
        if (need <= 0) continue;
        const externalId = String(dto.externalId ?? '');
        if (externalId === '' || selectedExternal.has(externalId)) continue;
        if (!allowDone && recent.has(externalId)) continue;
        selected.push(dto);
        selectedExternal.add(externalId);
        if (need === 1) remaining.delete(module);
        else remaining.set(module, need - 1);
      }
      if (remaining.size === 0) break;
    }
    if (remaining.size === 0) break;
  }

  if (remaining.size > 0) {
    throw new Error(
      `申论题池不足：还缺 ${[...remaining.entries()]
        .map(([module, count]) => `${module} ${count} 题`)
        .join('、')}`
    );
  }

  // 按申论卷面顺序排列：第 1 题 10 分、第 5 题 35 分；不能让跨卷抽题打乱首尾分值。
  const shenlunOrder = [
    'shenlun_summary',
    'shenlun_analysis',
    'shenlun_countermeasure',
    'shenlun_practical_writing',
    'shenlun_essay'
  ];
  selected.sort(
    (a, b) =>
      shenlunOrder.indexOf(String(a.module)) - shenlunOrder.indexOf(String(b.module))
  );

  const summary = executeImport(ctx, selected, 'skip', null, true, {
    sourceFile: 'source-compose:shenlun/智能组卷',
    format: 'json'
  });
  if (summary.failed.length > 0) {
    throw new Error(
      `申论题目入库失败：${summary.failed
        .slice(0, 3)
        .map((failure) => `第 ${failure.index + 1} 题 ${failure.reason}`)
        .join('；')}`
    );
  }

  const externalIds = selected.map((dto) => String(dto.externalId ?? '')).filter((id) => id !== '');
  const rows: Array<{ id: string; externalId: string | null }> = [];
  for (let offset = 0; offset < externalIds.length; offset += 500) {
    const chunk = externalIds.slice(offset, offset + 500);
    rows.push(
      ...ctx.orm
        .select({ id: questions.id, externalId: questions.externalId })
        .from(questions)
        .where(inArray(questions.externalId, chunk))
        .all()
    );
  }
  const idByExternal = new Map(
    rows
      .filter((row): row is { id: string; externalId: string } => row.externalId !== null)
      .map((row) => [row.externalId, row.id])
  );
  const questionIds = selected
    .map((dto) => idByExternal.get(String(dto.externalId ?? '')))
    .filter((id): id is string => id !== undefined);
  if (questionIds.length !== requestedTotal) {
    throw new Error(`申论题目入库后数量不符：需要 ${requestedTotal} 题，实际 ${questionIds.length} 题`);
  }

  const moduleDistribution: Record<string, number> = {};
  const subModuleDistribution: Record<string, number> = {};
  let totalTimeEstimateSeconds = 0;
  for (const dto of selected) {
    const module = String(dto.module);
    moduleDistribution[module] = (moduleDistribution[module] ?? 0) + 1;
    const subModule = String(dto.subModule ?? '');
    if (subModule !== '') subModuleDistribution[subModule] = (subModuleDistribution[subModule] ?? 0) + 1;
    totalTimeEstimateSeconds += 25 * 60;
  }

  return {
    questionIds,
    meta: {
      moduleDistribution,
      subModuleDistribution,
      difficultyDistribution: { easy: 0, medium: 0, hard: 0 },
      totalTimeEstimateSeconds,
      warnings: summary.skipped > 0 ? [`${summary.skipped} 道申论题已存在，直接复用`] : []
    }
  };
}

/** 按需导入一套申论源 JSON，返回数据库试卷 id（fenbi-shenlun-<paperId>）。 */
export async function importShenlunSourcePaper(
  ctx: DbContext,
  paperIdInput: string | number
): Promise<{ paperId: string; imported: number; skipped: number; total: number; questionCount: number }> {
  const root = resolveShenlunRoot(ctx);
  if (root === null) throw new Error('未找到申论源题库目录（历年试卷/题库/申论/catalog.json）');
  const numeric = Number(String(paperIdInput).replace(/^fenbi-shenlun-/, ''));
  if (!Number.isFinite(numeric) || numeric <= 0) throw new Error(`申论试卷 id 不合法：${String(paperIdInput)}`);
  const catalog = readCatalog(root);
  const paper = catalog.papers.find((row) => row.paperId === numeric);
  if (paper === undefined) throw new Error(`申论 catalog.json 中没有这套卷：${numeric}`);
  const id = shenlunSourcePaperDbId(numeric);
  const imported = importedPaperMap(ctx);
  const existing = imported.get(id);
  if (existing !== undefined && existing.linked >= paper.questionCount) {
    // 即使不重新导入，也按 catalog 的最新 questionIds 重写试卷—题目关联：
    // 旧库可能还挂着已从 catalog 移除的导语母题，只按 linked 计数会永远判为「已导入」。
    const externalIds = paper.questionIds.map((questionId) => `shenlun-${questionId}`);
    const rows = ctx.orm
      .select({ id: questions.id, externalId: questions.externalId })
      .from(questions)
      .where(inArray(questions.externalId, externalIds))
      .all();
    const byExternal = new Map<string, string>();
    for (const row of rows) {
      if (row.externalId === null) continue;
      byExternal.set(row.externalId, row.id);
      // upsertPaper 按 catalog 的数字 questionId 取关联，必须同时提供裸数字别名。
      const numericId = /^shenlun-(\d+)$/.exec(row.externalId)?.[1];
      if (numericId !== undefined) byExternal.set(numericId, row.id);
    }
    if (byExternal.size === paper.questionCount) {
      upsertPaper(ctx, paper, byExternal, root, id);
      return {
        paperId: id,
        imported: 0,
        skipped: paper.questionCount,
        total: paper.questionCount,
        questionCount: paper.questionCount
      };
    }
    // 有关联缺失（旧库只导了一半）：继续走完整导入路径补齐。
  }
  const assets = new AssetStore(root);
  const { dtos } = await buildShenlunDtos(root, paper, assets);
  for (const dto of dtos) {
    const problem = validateDto(dto);
    if (problem !== null) throw new Error(`题目 ${String(dto.externalId)} 校验失败：${problem}`);
  }
  const summary = executeImport(ctx, dtos, 'skip', null, true, {
    sourceFile: `source-library:${paper.folder}/${jsonFileNameOf(paper)}`,
    format: 'json'
  });
  if (summary.failed.length > 0) {
    throw new Error(
      `有 ${summary.failed.length} 道申论题入库失败：${summary.failed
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
  const byExternal = new Map<string, string>();
  for (const row of questionRows) {
    if (row.externalId === null) continue;
    byExternal.set(row.externalId, row.id);
    const numericId = /^shenlun-(\d+)$/.exec(row.externalId)?.[1];
    if (numericId !== undefined) byExternal.set(numericId, row.id);
  }
  upsertPaper(ctx, paper, byExternal, root, id);
  indexSinglePaper(ctx, root, paper);
  return {
    paperId: id,
    imported: summary.imported,
    skipped: summary.skipped,
    total: dtos.length,
    questionCount: paper.questionCount
  };
}

/* ============================== 智能组卷：直接从未导入的源 JSON 抽题 ============================== */

const SOURCE_MODULE_ORDER: Array<QuestionImportDto['module']> = [
  'political_theory',
  'common_knowledge',
  'verbal',
  'quantitative',
  'judgment',
  'data_analysis'
];

const SOURCE_MODULE_LABELS: Record<string, string> = {
  political_theory: '政治理论',
  common_knowledge: '常识判断',
  verbal: '言语理解与表达',
  quantitative: '数量关系',
  judgment: '判断推理',
  data_analysis: '资料分析'
};

/** 粉笔行测卷面默认题量：政治 20 / 常识 15 / 言语 30 / 数量 10 / 判断 35 / 资料 20。 */
const SOURCE_DEFAULT_COUNTS: Record<string, number> = {
  political_theory: 20,
  common_knowledge: 15,
  verbal: 30,
  quantitative: 10,
  judgment: 35,
  data_analysis: 20
};

interface SourcePoolCache {
  key: string;
  byModule: Map<string, SourcePoolSegment[]>;
}

let sourcePoolCache: SourcePoolCache | null = null;

function sourcePoolOf(ctx: DbContext): { root: string; pool: SourcePoolCache; catalog: SourceCatalog } {
  const root = resolveSourceRoot(ctx);
  if (root === null) throw new Error('未找到源题库目录（历年试卷/题库/行测）');
  const catalogFile = path.join(root, 'catalog.json');
  const st = statSync(catalogFile);
  const key = `${root}|${st.size}|${st.mtimeMs}`;
  if (sourcePoolCache !== null && sourcePoolCache.key === key) {
    return { root, pool: sourcePoolCache, catalog: readCatalog(root) };
  }
  const catalog = readCatalog(root);
  const byModule = buildSourcePoolSegments(catalog.papers, moduleForChapter);
  sourcePoolCache = { key, byModule };
  return { root, pool: sourcePoolCache, catalog };
}

function seededRandom(seed: number | string | undefined): () => number {
  if (seed === undefined || seed === null || seed === '') {
    return () => randomInt(0, 1_000_000) / 1_000_000;
  }
  let h = 2166136261;
  for (const ch of String(seed)) {
    h ^= ch.codePointAt(0) ?? 0;
    h = Math.imul(h, 16777619);
  }
  let state = h >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 把粉笔 keypoint 名称归到用户要求的宽口径子模块。 */
function broadSubModule(
  module: QuestionImportDto['module'],
  keypoint: string | undefined
): string | null {
  const name = (keypoint ?? '').trim();
  if (module === 'verbal') {
    if (/语句|排序|接语|衔接|下文推断/.test(name)) return '语句表达';
    if (/词句理解/.test(name)) return '片段阅读';
    if (/选词|填空|成语|实词|虚词|词的辨析|混搭/.test(name)) return '选词填空';
    return '片段阅读';
  }
  if (module === 'judgment') {
    if (/图形|数量规律|位置规律|样式规律|属性规律|空间|六面体|截面|视图|拼合|黑白块|特殊规律/.test(name)) {
      return '图形推理';
    }
    if (/定义/.test(name)) return '定义判断';
    // 类比推理的 keypoint 常写作「语义-其他 / 逻辑关系-对应关系 / 语义关系-近义关系」，
    // 不一定带「类比」二字；必须在逻辑判断之前识别。
    if (/类比|语义|逻辑关系|全同|近义|反义|并列|包容|交叉|对应/.test(name)) {
      return '类比推理';
    }
    return '逻辑判断';
  }
  return null;
}

/**
 * 按「模块 + 宽口径子模块」从候选源卷中抽题。
 * 只读取候选卷 JSON 的 keypoints/题号，不下载图片、不写数据库；
 * 读完仍未满足时返回已有结果，由调用方用模块级抽样补齐并给出 warning。
 */
function selectSourceBySubModules(
  root: string,
  catalog: SourceCatalog,
  config: SourceComposeConfig,
  counts: Record<string, number>,
  rng: () => number,
  recent: ReadonlySet<string> | null,
  used: Set<string>,
  warnings: string[]
): SelectedSourceEntry[] {
  const subTargets = config.subModuleCounts ?? {};
  const wantedModules = new Map<string, number>();
  for (const module of SOURCE_MODULE_ORDER) {
    const want = Math.max(0, Math.floor(Number(counts[module] ?? 0)));
    if (want > 0) wantedModules.set(module, want);
  }
  if (wantedModules.size === 0) return [];

  const regions = config.regions !== undefined && config.regions.length > 0 ? new Set(config.regions) : null;
  const paperPasses = (paper: CatalogPaper): boolean => {
    if (config.yearFrom !== undefined && paper.year < config.yearFrom) return false;
    if (regions !== null && !regions.has(paper.region)) return false;
    if (config.difficultyMin !== undefined && paper.difficulty < config.difficultyMin) return false;
    if (config.difficultyMax !== undefined && paper.difficulty > config.difficultyMax) return false;
    return true;
  };
  const currentYear = new Date().getFullYear();
  const weighted = catalog.papers
    .filter(paperPasses)
    .map((paper) => {
      const age = Math.max(0, currentYear - paper.year);
      const weight = age <= 10 ? 12 - age : 1;
      return { paper, key: Math.pow(Math.max(rng(), Number.MIN_VALUE), 1 / weight) };
    })
    .sort((a, b) => b.key - a.key)
    .map((entry) => entry.paper);

  const selected: SelectedSourceEntry[] = [];
  const selectedByModule = new Map<string, number>();
  const selectedBySub = new Map<string, Map<string, number>>();
  const allMet = (): boolean =>
    [...wantedModules.entries()].every(([module, want]) => (selectedByModule.get(module) ?? 0) >= want);

  let readPapers = 0;
  for (const paper of weighted) {
    if (allMet() || readPapers >= 120) break;
    readPapers += 1;
    let bundle: SourceBundle;
    try {
      bundle = readSourceBundle(jsonPathOf(root, paper));
    } catch (error) {
      warnings.push(`跳过「${paper.source}」：${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const order = [...Array(paper.questionIds.length).keys()];
    for (let i = order.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = order[i] as number;
      order[i] = order[j] as number;
      order[j] = tmp;
    }
    for (const index of order) {
      if (allMet()) break;
      const chapter = chapterForIndex(paper, index);
      const module = moduleForChapter(chapter.name);
      const moduleWant = wantedModules.get(module);
      if (moduleWant === undefined) continue;
      if ((selectedByModule.get(module) ?? 0) >= moduleWant) continue;
      const externalId = paper.questionIds[index];
      if (externalId === undefined) continue;
      const id = String(externalId);
      if (used.has(id)) continue;
      if (recent !== null && recent.has(id)) continue;

      const targetForModule = subTargets[module];
      let subModule: string | null = null;
      if (targetForModule !== undefined) {
        subModule = broadSubModule(module, bundle.keypoints[index]?.[0]?.name);
        if (subModule === null) continue;
        const target = Math.max(0, Math.floor(Number(targetForModule[subModule] ?? 0)));
        if (target <= 0) continue;
        const subMap = selectedBySub.get(module) ?? new Map<string, number>();
        if ((subMap.get(subModule) ?? 0) >= target) continue;
      }

      const count = Math.max(1, Number(chapter.questionCount) || 1);
      const timePer =
        typeof chapter.timeSeconds === 'number' && count > 0 ? chapter.timeSeconds / count : 60;
      selected.push({
        paperId: paper.paperId,
        externalId: id,
        module,
        ...(subModule === null ? {} : { subModule }),
        year: paper.year,
        difficulty: paper.difficulty,
        region: paper.region,
        timeSeconds: timePer
      });
      used.add(id);
      selectedByModule.set(module, (selectedByModule.get(module) ?? 0) + 1);
      if (subModule !== null) {
        const subMap = selectedBySub.get(module) ?? new Map<string, number>();
        subMap.set(subModule, (subMap.get(subModule) ?? 0) + 1);
        selectedBySub.set(module, subMap);
      }
    }
  }
  return selected;
}

export interface SourceComposeConfig {
  mode?: string;
  moduleCounts?: Record<string, number>;
  yearFrom?: number | undefined;
  excludeRecentDays?: number | undefined;
  regions?: string[] | undefined;
  difficultyMin?: number | undefined;
  difficultyMax?: number | undefined;
  avoidDone?: boolean | undefined;
  strictCount?: boolean | undefined;
  subModuleCounts?: Record<string, Record<string, number>> | undefined;
  seed?: number | string | undefined;
}

export interface SourceComposeResult {
  questionIds: string[];
  meta: {
    moduleDistribution: Record<string, number>;
    subModuleDistribution: Record<string, number>;
    difficultyDistribution: Record<string, number>;
    totalTimeEstimateSeconds: number;
    warnings: string[];
  };
}

/**
 * 智能组卷：从全部已下载的历年试卷 JSON 里按模块题量随机抽题。
 * importSelected=false 时只返回预览（questionIds 为 src: 前缀的占位），不写数据库；
 * importSelected=true 时只导入被抽中的题目，并建立一张隐藏的「智能组卷」试卷用于会话关联，
 * 这样专题题库仍然为 0（题目都挂在 paper_questions 上）。
 */
export async function composeSourceQuestions(
  ctx: DbContext,
  config: SourceComposeConfig,
  importSelected: boolean
): Promise<SourceComposeResult> {
  const { root, pool, catalog } = sourcePoolOf(ctx);
  const rng = seededRandom(config.seed);
  const counts =
    config.moduleCounts !== undefined && Object.keys(config.moduleCounts).length > 0
      ? config.moduleCounts
      : SOURCE_DEFAULT_COUNTS;
  const regions = config.regions !== undefined && config.regions.length > 0 ? new Set(config.regions) : null;
  // 智能组卷默认避开所有做过的题（不是绝对）：先全量排除，抽不满时再放宽。
  // 快速练习仍按原有「近 N 天避重」口径。
  const recent =
    config.avoidDone === true
      ? new Set(
          (
            ctx.raw
              .prepare(
                `SELECT DISTINCT q.external_id AS id
                 FROM answer_records ar JOIN questions q ON q.id = ar.question_id
                 WHERE q.external_id IS NOT NULL`
              )
              .all() as Array<{ id: string }>
          ).map((row) => row.id)
        )
      : config.excludeRecentDays !== undefined && config.excludeRecentDays > 0
        ? new Set(
            (
              ctx.raw
                .prepare(
                  `SELECT DISTINCT q.external_id AS id
                   FROM answer_records ar JOIN questions q ON q.id = ar.question_id
                   WHERE ar.answered_at >= ? AND q.external_id IS NOT NULL`
                )
                .all(Date.now() - config.excludeRecentDays * 24 * 60 * 60 * 1000) as Array<{ id: string }>
            ).map((row) => row.id)
          )
        : null;
  const passes = (segment: SourcePoolSegment): boolean => {
    if (config.yearFrom !== undefined && segment.year < config.yearFrom) return false;
    if (regions !== null && !regions.has(segment.region)) return false;
    if (config.difficultyMin !== undefined && segment.difficulty < config.difficultyMin) return false;
    if (config.difficultyMax !== undefined && segment.difficulty > config.difficultyMax) return false;
    return true;
  };

  const warnings: string[] = [];
  const used = new Set<string>();
  const paperById = new Map(catalog.papers.map((paper) => [paper.paperId, paper]));
  const selected: SelectedSourceEntry[] = [];
  const hasSubTargets =
    config.subModuleCounts !== undefined && Object.keys(config.subModuleCounts).length > 0;
  if (hasSubTargets) {
    selected.push(
      ...selectSourceBySubModules(root, catalog, config, counts, rng, recent, used, warnings)
    );
    // 子模块候选不足时，用模块级抽样补齐；这会破坏严格子模块分布，必须明确提示。
    const selectedByModule = new Map<string, number>();
    for (const entry of selected) {
      selectedByModule.set(entry.module, (selectedByModule.get(entry.module) ?? 0) + 1);
    }
    let filled = 0;
    for (const module of SOURCE_MODULE_ORDER) {
      const want = Math.max(0, Math.floor(Number(counts[module] ?? 0)));
      const missing = want - (selectedByModule.get(module) ?? 0);
      if (missing <= 0) continue;
      const candidates = (pool.byModule.get(module) ?? []).filter(passes);
      const result = sampleSourceSegments(
        candidates,
        paperById,
        missing,
        used,
        recent,
        rng,
        (segment) => {
          const age = Math.max(0, new Date().getFullYear() - segment.year);
          return age <= 10 ? 12 - age : 1;
        }
      );
      if (result.picked.length > 0) {
        selected.push(...result.picked);
        filled += result.picked.length;
      }
      if (result.available < missing) {
        warnings.push(
          `模块 ${SOURCE_MODULE_LABELS[module] ?? module} 可用 ${result.available} 题，不足 ${missing} 题`
        );
      }
    }
    if (filled > 0) {
      warnings.push(
        `部分子模块题目不足，已用模块级抽题补齐 ${filled} 题；言语/判断的子模块分布可能偏离目标`
      );
    }
  } else {
    for (const module of SOURCE_MODULE_ORDER) {
      const want = Math.max(0, Math.floor(Number(counts[module] ?? 0)));
      if (want === 0) continue;
      const candidates = (pool.byModule.get(module) ?? []).filter(passes);
      const result = sampleSourceSegments(
        candidates,
        paperById,
        want,
        used,
        recent,
        rng,
        // 近 10 年优先：年份越近权重越高，10 年前权重降为 1。
        (segment) => {
          const age = Math.max(0, new Date().getFullYear() - segment.year);
          return age <= 10 ? 12 - age : 1;
        }
      );
      if (result.available < want) {
        warnings.push(
          `模块 ${SOURCE_MODULE_LABELS[module] ?? module} 可用 ${result.available} 题，不足 ${want} 题`
        );
      }
      selected.push(...result.picked);
    }
  }
  const requestedTotal = SOURCE_MODULE_ORDER.reduce(
    (sum, module) => sum + Math.max(0, Math.floor(Number(counts[module] ?? 0))),
    0
  );
  // 题量不足且开了「避开做过的题」：先允许重复做过的题补齐，而不是直接失败。
  // 仍然保证同一场组卷内不重复（used 集合继续生效）。
  if (config.avoidDone === true && selected.length < requestedTotal) {
    const selectedByModule = new Map<string, number>();
    for (const entry of selected) {
      selectedByModule.set(entry.module, (selectedByModule.get(entry.module) ?? 0) + 1);
    }
    let relaxed = 0;
    for (const module of SOURCE_MODULE_ORDER) {
      const want = Math.max(0, Math.floor(Number(counts[module] ?? 0)));
      const missing = want - (selectedByModule.get(module) ?? 0);
      if (missing <= 0) continue;
      const candidates = (pool.byModule.get(module) ?? []).filter(passes);
      const retry = sampleSourceSegments(
        candidates,
        paperById,
        missing,
        used,
        null,
        rng,
        (segment) => {
          const age = Math.max(0, new Date().getFullYear() - segment.year);
          return age <= 10 ? 12 - age : 1;
        }
      );
      if (retry.picked.length > 0) {
        selected.push(...retry.picked);
        relaxed += retry.picked.length;
      }
    }
    if (relaxed > 0) {
      warnings.push(`已做过的题较多，为保证题量放宽避重 ${relaxed} 题（同一场仍然不重复）`);
    }
  }
  if (config.strictCount === true && selected.length < requestedTotal) {
    throw new Error(
      `题量不足：需要 ${requestedTotal} 题，当前只能抽取 ${selected.length} 题。` +
        (warnings.length > 0 ? `原因：${warnings.join('；')}` : '')
    );
  }
  const moduleDistribution: Record<string, number> = {};
  const subModuleDistribution: Record<string, number> = {};
  const difficultyDistribution: Record<string, number> = { easy: 0, medium: 0, hard: 0 };
  let totalTimeEstimateSeconds = 0;
  for (const entry of selected) {
    moduleDistribution[entry.module] = (moduleDistribution[entry.module] ?? 0) + 1;
    if (entry.subModule !== undefined) {
      subModuleDistribution[entry.subModule] = (subModuleDistribution[entry.subModule] ?? 0) + 1;
    }
    const bucket = entry.difficulty <= 2.5 ? 'easy' : entry.difficulty >= 4 ? 'hard' : 'medium';
    difficultyDistribution[bucket] = (difficultyDistribution[bucket] ?? 0) + 1;
    totalTimeEstimateSeconds += Math.max(30, Math.round(entry.timeSeconds));
  }
  const meta = {
    moduleDistribution,
    subModuleDistribution,
    difficultyDistribution,
    totalTimeEstimateSeconds,
    warnings
  };
  if (!importSelected) {
    return { questionIds: selected.map((entry) => `src:${entry.externalId}`), meta };
  }
  if (selected.length === 0) throw new Error('源题库没有可抽取的题目');

  const catalogById = paperById;
  const groups = new Map<number, string[]>();
  for (const entry of selected) {
    const list = groups.get(entry.paperId) ?? [];
    list.push(entry.externalId);
    groups.set(entry.paperId, list);
  }
  const assets = new AssetStore(root);
  const importedIds = new Set<string>();
  for (const [paperId, externalIds] of groups) {
    const paper = catalogById.get(paperId);
    if (paper === undefined) continue;
    try {
      const { dtos } = await buildPaperDtos(root, paper, assets, new Set(externalIds));
      const summary = executeImport(ctx, dtos, 'skip', null, true, {
        sourceFile: `source-compose:${paper.folder}/${jsonFileNameOf(paper)}`,
        format: 'json'
      });
      if (summary.failed.length > 0) {
        warnings.push(`「${paper.source}」有 ${summary.failed.length} 题导入失败`);
      }
      for (const dto of dtos) importedIds.add(String(dto.externalId));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[source-compose] 跳过 ${paper.source}: ${message}`);
      warnings.push(`跳过「${paper.source}」：${message}`);
    }
  }
  const successful = selected.filter((entry) => importedIds.has(entry.externalId));
  if (successful.length === 0) {
    throw new Error(`抽取到的题目全部导入失败：${warnings.slice(-5).join('；') || '未知原因'}`);
  }

  const externalIds = successful.map((entry) => entry.externalId);
  const rows: Array<{ id: string; externalId: string | null }> = [];
  for (let offset = 0; offset < externalIds.length; offset += 500) {
    const chunk = externalIds.slice(offset, offset + 500);
    rows.push(
      ...ctx.orm
        .select({ id: questions.id, externalId: questions.externalId })
        .from(questions)
        .where(inArray(questions.externalId, chunk))
        .all()
    );
  }
  const dbIdByExternal = new Map(
    rows
      .filter((row): row is { id: string; externalId: string } => row.externalId !== null)
      .map((row) => [row.externalId, row.id])
  );
  const ordered = successful
    .map((entry) => ({ entry, id: dbIdByExternal.get(entry.externalId) }))
    .filter((row): row is { entry: SelectedSourceEntry; id: string } => row.id !== undefined);
  if (ordered.length === 0) throw new Error('抽取题目未能写入数据库');

  const chapterCounts = new Map<string, { count: number; timeSeconds: number }>();
  for (const { entry } of ordered) {
    const row = chapterCounts.get(entry.module) ?? { count: 0, timeSeconds: 0 };
    row.count += 1;
    row.timeSeconds += Math.max(30, Math.round(entry.timeSeconds));
    chapterCounts.set(entry.module, row);
  }
  const chapters: PaperChapter[] = SOURCE_MODULE_ORDER.filter((module) => chapterCounts.has(module)).map(
    (module) => {
      const row = chapterCounts.get(module)!;
      return {
        name: SOURCE_MODULE_LABELS[module] ?? module,
        questionCount: row.count,
        timeSeconds: row.timeSeconds
      };
    }
  );
  const now = new Date();
  const stamp = `${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(
    now.getHours()
  ).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const avgDifficulty =
    ordered.reduce((sum, row) => sum + row.entry.difficulty, 0) / Math.max(1, ordered.length);
  const synthetic: CatalogPaper = {
    paperId: 0,
    rawName: '智能组卷',
    year: now.getFullYear(),
    group: '智能组卷',
    region: '智能组卷',
    variant: '',
    difficulty: Math.round(avgDifficulty * 10) / 10,
    source: `智能组卷 · ${stamp} · ${ordered.length}题 · ${randomUUID().slice(0, 6)}`,
    questionCount: ordered.length,
    chapters,
    questionIds: ordered.map((row) => row.entry.externalId),
    folder: '',
    pdfFile: ''
  };
  const byExternal = new Map(dbIdByExternal);
  upsertPaper(ctx, synthetic, byExternal, root, `fenbi-compose-${randomUUID()}`);
  return {
    questionIds: ordered.map((row) => row.id),
    meta: {
      moduleDistribution,
      subModuleDistribution,
      difficultyDistribution,
      totalTimeEstimateSeconds,
      warnings
    }
  };
}

/**
 * 修复「源 JSON 题目已导入、但缺少 paper_questions 关联」的孤儿题（例如智能组卷中途失败）。
 * 只在来源能匹配到 catalog 试卷时处理：建立一张隐藏的「智能组卷（历史自动关联）」试卷，
 * 把孤儿题挂到 paper_questions 上，保证专题题库（无 paper_questions 的题）保持 0。
 */
export function repairSourceTopicOrphans(ctx: DbContext): number {
  const orphans = ctx.raw
    .prepare(
      `SELECT q.id AS id, q.external_id AS external_id, q.source AS source
       FROM questions q
       WHERE q.external_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM paper_questions pq WHERE pq.question_id = q.id)`
    )
    .all() as Array<{ id: string; external_id: string; source: string }>;
  if (orphans.length === 0) return 0;
  const xingceRoot = resolveSourceRoot(ctx);
  const catalogs: Array<{ root: string; subject: 'xingce' | 'shenlun'; papers: CatalogPaper[] }> = [];
  if (xingceRoot !== null) {
    try {
      catalogs.push({ root: xingceRoot, subject: 'xingce', papers: readCatalog(xingceRoot).papers });
    } catch {
      /* ignore */
    }
    const shenlunRoot = path.join(path.dirname(xingceRoot), '申论');
    if (existsSync(path.join(shenlunRoot, 'catalog.json'))) {
      try {
        catalogs.push({ root: shenlunRoot, subject: 'shenlun', papers: readCatalog(shenlunRoot).papers });
      } catch {
        /* ignore */
      }
    }
  }
  if (catalogs.length === 0) return 0;
  const bySource = new Map<string, { root: string; paper: CatalogPaper }>();
  for (const catalog of catalogs) {
    for (const paper of catalog.papers) bySource.set(paper.source, { root: catalog.root, paper });
  }
  const groups = new Map<string, Array<{ id: string; external_id: string }>>();
  for (const orphan of orphans) {
    if (!bySource.has(orphan.source)) continue;
    const list = groups.get(orphan.source) ?? [];
    list.push({ id: orphan.id, external_id: orphan.external_id });
    groups.set(orphan.source, list);
  }
  let repaired = 0;
  for (const [source, rows] of groups) {
    const hit = bySource.get(source);
    if (hit === undefined) continue;
    const now = new Date();
    const synthetic: CatalogPaper = {
      paperId: 0,
      rawName: '智能组卷（历史自动关联）',
      year: hit.paper.year,
      group: '智能组卷',
      region: hit.paper.region,
      variant: '',
      difficulty: hit.paper.difficulty,
      source: `智能组卷（历史自动关联） · ${now.toISOString()} · ${rows.length}题 · ${randomUUID().slice(0, 6)}`,
      questionCount: rows.length,
      chapters: [{ name: '智能组卷', questionCount: rows.length }],
      questionIds: rows.map((row) => row.external_id),
      folder: '',
      pdfFile: ''
    };
    const byExternal = new Map(rows.map((row) => [row.external_id, row.id]));
    try {
      upsertPaper(ctx, synthetic, byExternal, hit.root, `fenbi-compose-repair-${randomUUID()}`);
      repaired += rows.length;
    } catch (error) {
      console.warn('[source-compose] orphan repair failed:', error);
    }
  }
  return repaired;
}
