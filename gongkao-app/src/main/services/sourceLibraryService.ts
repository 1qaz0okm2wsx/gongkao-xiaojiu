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
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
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
import { executeImportAsync } from './importer';
import { isLexicallyWithin, withinReal } from './pathSafety';
import { broadSubModule } from './subModuleMap';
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

/** 源题库科目：行测（external_id 裸数字 id）/ 申论（external_id 带 `shenlun-` 前缀）。 */
export type SourceSubject = 'xingce' | 'shenlun';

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
  try {
    if (!statSync(root).isDirectory()) return false;
    const catalog = path.join(root, 'catalog.json');
    if (!statSync(catalog).isFile()) return false;
    // S-8：catalog.json 若是指向目录外的符号链接，不能当作合法源根。
    const rel = path.relative(realpathSync(root), realpathSync(catalog));
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

/** candidate 是否位于 root 之内（词法判断，不含 root 自身）。 */
function isPathWithinRoot(root: string, candidate: string): boolean {
  return isLexicallyWithin(root, candidate);
}

/**
 * S-8：读源 JSON 前的路径包含性复检 —— 词法上必须在根内，存在时再用 realpath 确认没有
 * 通过符号链接逃出根目录，且必须是常规文件。
 */
function assertSourceFileWithinRoot(root: string, candidate: string): string {
  const resolved = path.resolve(candidate);
  if (!isPathWithinRoot(root, resolved)) throw new Error(`源文件路径越界：${candidate}`);
  if (existsSync(resolved)) {
    let realRoot: string;
    let realFile: string;
    try {
      realRoot = realpathSync(root);
      realFile = realpathSync(resolved);
    } catch {
      throw new Error(`源文件路径无法解析：${candidate}`);
    }
    if (!isPathWithinRoot(realRoot, realFile)) throw new Error(`源文件路径越界：${candidate}`);
    if (!statSync(realFile).isFile()) throw new Error(`源文件不是常规文件：${candidate}`);
  }
  return resolved;
}

/** 解析 source_question_index.json_path（相对根）并做包含性复检。 */
function resolveIndexedJsonPath(root: string, jsonPath: string): string {
  if (
    typeof jsonPath !== 'string' ||
    jsonPath.trim() === '' ||
    jsonPath.includes('\0') ||
    path.isAbsolute(jsonPath)
  ) {
    throw new Error(`源索引 json_path 不合法：${jsonPath}`);
  }
  return assertSourceFileWithinRoot(root, path.resolve(root, jsonPath));
}

/** 带包含性复检的源 JSON 读取（sourceLibraryService 内所有读源 JSON 的地方统一走这里）。 */
function readSourceBundleAt(root: string, file: string): SourceBundle {
  return readSourceBundle(assertSourceFileWithinRoot(root, file));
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
  const raw = typeof root === 'string' ? root.trim() : '';
  if (raw === '' || raw.includes('\0')) throw new Error('源题库目录不合法');
  const resolved = path.resolve(raw);
  if (resolved === path.parse(resolved).root) throw new Error('不能把磁盘根目录设为源题库目录');
  const normalized = normalizeSourceRoot(resolved);
  if (!isValidSourceRoot(normalized)) {
    throw new Error(`目录里没有找到 catalog.json（或 行测/catalog.json）：${resolved}`);
  }
  // S-8：catalog 必须能解析。坏 catalog 不能写进配置并清空已有索引（此前先写 KV 再在总览时才报错）。
  try {
    readCatalog(normalized);
  } catch (error) {
    throw new Error(`catalog.json 校验失败：${error instanceof Error ? error.message : String(error)}`);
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
  /** 试卷行里记录的实际卷面题量（P0-4：跳过坏题后由 upsertPaper 写入有效题量） */
  questionCount: number;
}

function importedPaperMap(ctx: DbContext): Map<string, ImportedPaperRow> {
  const rows = ctx.raw
    .prepare(
      `SELECT p.id AS id, p.source AS source, p.question_count AS questionCount, COUNT(pq.question_id) AS linked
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
  _paper: CatalogPaper,
  jsonAvailable: boolean,
  imported: ImportedPaperRow | undefined
): SourcePaperStatus {
  if (imported !== undefined) {
    // 以入库时记录的卷面题量为准：P0-4 跳过空题干/空解析题后，有效题量会小于 catalog 原值，
    // 若仍按 catalog 比较，这套卷会永远停留在 partial 并在每次导入时重复处理。
    return imported.linked >= imported.questionCount ? 'imported' : 'partial';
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
    // 与 resolvePaperPdf 同口径：PDF 必须是根内真实常规文件（目录链接/符号链接逃逸不算可用）
    const pdfAvailable = pdfPath !== null && fileExists(pdfPath) && withinReal(root, pdfPath);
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

/**
 * 按真实字节（magic）识别图片 MIME；contentType 只在字节无法识别时兜底。
 * 真实源站存在 `.bmp` 图片返回 `Content-Type: image/jpeg` 但响应体是 BMP 字节的情况，
 * 若只信 contentType 会把 BMP 标成 image/jpeg 写进 data URI，浏览器按 JPEG 解码失败。
 */
export function sniffImageMime(bytes: Buffer, contentType: string, url: string): string {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  if (bytes.length >= 6 && (bytes.subarray(0, 6).toString() === 'GIF89a' || bytes.subarray(0, 6).toString() === 'GIF87a')) return 'image/gif';
  if (bytes.length >= 18 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    // 'BM' 魔数 + 合法 DIB 头长度（BITMAPCOREHEADER / INFOHEADER / V2~V5）
    const dibSize = bytes.readUInt32LE(14);
    if (dibSize === 12 || dibSize === 40 || dibSize === 52 || dibSize === 56 || dibSize === 64 || dibSize === 108 || dibSize === 124) {
      return 'image/bmp';
    }
  }
  if (/^image\/(?:png|jpeg|webp|gif|bmp)/i.test(contentType)) return contentType.split(';')[0] ?? 'image/png';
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

/** 将 IPv6 文本解析为 8 个 16 位段；非法返回 null。支持 :: 压缩、末尾点分 IPv4、zone id。 */
function parseIpv6Groups(address: string): number[] | null {
  let value = stripIpv6Brackets(address.trim()).toLowerCase();
  const zone = value.indexOf('%');
  if (zone >= 0) value = value.slice(0, zone);
  const lastColon = value.lastIndexOf(':');
  if (lastColon >= 0 && value.slice(lastColon + 1).includes('.')) {
    const parts = value.slice(lastColon + 1).split('.');
    if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p))) return null;
    const octets = parts.map((p) => Number(p));
    if (octets.some((n) => n < 0 || n > 255)) return null;
    const hi = ((octets[0] ?? 0) << 8) | (octets[1] ?? 0);
    const lo = ((octets[2] ?? 0) << 8) | (octets[3] ?? 0);
    value = `${value.slice(0, lastColon + 1)}${hi.toString(16)}:${lo.toString(16)}`;
  }
  const halves = value.split('::');
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (part === '') return [];
    const out: number[] = [];
    for (const g of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(Number.parseInt(g, 16));
    }
    return out;
  };
  if (halves.length === 1) {
    const groups = parsePart(halves[0] ?? '');
    return groups !== null && groups.length === 8 ? groups : null;
  }
  const left = parsePart(halves[0] ?? '');
  const right = parsePart(halves[1] ?? '');
  if (left === null || right === null) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function groupsToIpv4(hi: number, lo: number): string {
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

function isPrivateIpv6(address: string): boolean {
  const groups = parseIpv6Groups(address);
  if (groups === null) return false;
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
  // :: 与 ::1（含 0:0:0:0:0:0:0:0 / …:1 全展开写法）
  if ((g0 | g1 | g2 | g3 | g4 | g5 | g6 | g7) === 0) return true;
  if ((g0 | g1 | g2 | g3 | g4 | g5 | g6) === 0 && g7 === 1) return true;
  // S-4：::ffff:0:0/96（IPv4-mapped，含 ::ffff:7f00:1 这类十六进制写法；URL 解析会把
  // [::ffff:127.0.0.1] 归一化成 [::ffff:7f00:1]）与 ::/96（IPv4-compatible，如 ::7f00:1）
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0xffff || g5 === 0)) {
    if (isPrivateIpv4(groupsToIpv4(g6, g7))) return true;
  }
  // 64:ff9b::/96 NAT64：内嵌 IPv4 在 g6/g7
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    if (isPrivateIpv4(groupsToIpv4(g6, g7))) return true;
  }
  // 2002::/16 6to4：内嵌 IPv4 在 g1/g2
  if (g0 === 0x2002 && isPrivateIpv4(groupsToIpv4(g1, g2))) return true;
  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 链路本地
  if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 组播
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

/** 已通过内网校验的解析地址（用于把 DNS 解析结果固定到实际连接，防 rebinding TOCTOU）。 */
export interface ResolvedImageAddress {
  address: string;
  family: 4 | 6;
}

export type ImageHostResolver = (host: string, url: string) => Promise<ResolvedImageAddress[]>;

/** 默认解析器：DNS 解析 + 内网判断（生产路径唯一校验点；测试可注入 resolveHost 绕过）。 */
export async function resolvePublicImageHost(
  host: string,
  url: string
): Promise<ResolvedImageAddress[]> {
  let resolved: Array<{ address: string; family: number }>;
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
  return resolved.map((item) => ({ address: item.address, family: item.family === 6 ? 6 : 4 }));
}

export interface SafeImageTarget {
  url: URL;
  /** 字面量 IP 为 null（Node 不调用 lookup，直接连字面量）；域名时为已校验地址集合。 */
  addresses: ResolvedImageAddress[] | null;
}

async function assertSafeImageUrl(
  url: string,
  resolveHost: ImageHostResolver = resolvePublicImageHost
): Promise<SafeImageTarget> {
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
    return { url: parsed, addresses: null };
  }
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === 'metadata.google.internal'
  ) {
    throw new Error(`图片地址指向本机/内网，已拒绝：${url}`);
  }
  const addresses = await resolveHost(host, url);
  if (addresses.length === 0) throw new Error(`图片域名没有可用地址：${url}`);
  return { url: parsed, addresses };
}

/**
 * 把已校验地址固定到本次连接：lookup 只回放这个集合，绝不重新解析。
 * 这样 `assertSafeImageUrl` 的 DNS 校验与实际 TCP 连接使用同一组地址，消除 DNS rebinding TOCTOU。
 */
export function createPinnedLookup(addresses: readonly ResolvedImageAddress[]): LookupFunction {
  const pinned = addresses.map((item) => ({ address: item.address, family: item.family }));
  return ((
    hostname: string,
    options: unknown,
    callback?: (err: NodeJS.ErrnoException | null, address?: unknown, family?: number) => void
  ): void => {
    let opts: { all?: boolean; family?: number | string } = {};
    let cb = callback;
    if (typeof options === 'function') {
      cb = options as typeof cb;
    } else if (typeof options === 'number' || typeof options === 'string') {
      opts = { family: Number(options) };
    } else if (options !== null && typeof options === 'object') {
      opts = options as { all?: boolean; family?: number | string };
    }
    if (cb === undefined) return;
    const family = Number(opts.family);
    const candidates =
      family === 4 || family === 6 ? pinned.filter((item) => item.family === family) : pinned;
    if (candidates.length === 0) {
      const error = new Error(`图片域名没有可用的已校验地址：${hostname}`) as NodeJS.ErrnoException;
      error.code = 'ENOTFOUND';
      cb(error);
      return;
    }
    if (opts.all === true) {
      cb(null, candidates.map((item) => ({ ...item })));
    } else {
      const first = candidates[0] as ResolvedImageAddress;
      cb(null, first.address, first.family);
    }
  }) as unknown as LookupFunction;
}

function requestImage(
  url: URL,
  addresses: readonly ResolvedImageAddress[] | null,
  signal: AbortSignal
): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const options: http.RequestOptions = {
      method: 'GET',
      agent: false, // 不复用 globalAgent 的 socket，保持「每请求独立连接 + 固定地址」语义
      signal,
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140 Safari/537.36',
        referer: 'https://www.fenbi.com/',
        // node:http 不像 fetch 那样自动解压：要求不压缩，否则 content-length/8MB 判断会被压缩体误导
        'accept-encoding': 'identity',
        accept: 'image/*,*/*;q=0.8'
      }
    };
    if (addresses !== null && addresses.length > 0) {
      options.lookup = createPinnedLookup(addresses);
    }
    const onResponse = (res: http.IncomingMessage): void => resolve(res);
    const req =
      url.protocol === 'https:'
        ? https.request(url, options, onResponse) // 不设 servername：证书仍按 URL 主机名校验
        : http.request(url, options, onResponse);
    req.on('error', reject);
    req.end();
  });
}

function imageTooLargeError(): Error & { noRetry: true } {
  const error = new Error(
    `图片超过 ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)}MB 上限`
  ) as Error & { noRetry: true };
  error.noRetry = true;
  return error;
}

async function readBodyWithLimit(res: http.IncomingMessage): Promise<Buffer> {
  const declared = Number.parseInt(String(res.headers['content-length'] ?? ''), 10);
  if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) {
    res.destroy();
    throw imageTooLargeError();
  }
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of res as AsyncIterable<Buffer>) {
      total += chunk.length;
      if (total > MAX_IMAGE_BYTES) {
        res.destroy();
        throw imageTooLargeError();
      }
      chunks.push(chunk);
    }
  } catch (error) {
    res.destroy();
    throw error;
  }
  if (total === 0) throw new Error('响应为空');
  return Buffer.concat(chunks);
}

const MAX_IMAGE_REDIRECTS = 5;

export async function downloadImage(
  url: string,
  attempt = 1,
  timeoutMs: number = SOURCE_IMAGE_TIMEOUT_MS,
  resolveHost: ImageHostResolver = resolvePublicImageHost
): Promise<{ bytes: Buffer; contentType: string }> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    let current = url;
    for (let hop = 0; hop <= MAX_IMAGE_REDIRECTS; hop += 1) {
      const safe = await assertSafeImageUrl(current, resolveHost);
      const res = await requestImage(safe.url, safe.addresses, controller.signal);
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        const rawLocation = res.headers.location;
        const location = Array.isArray(rawLocation) ? rawLocation[0] : rawLocation;
        res.destroy();
        if (location === undefined || location.trim() === '') {
          throw new Error(`图片重定向缺少 Location：${current}`);
        }
        current = new URL(location, safe.url).toString();
        continue;
      }
      if (status < 200 || status >= 300) {
        res.destroy();
        throw new Error(`HTTP ${status}`);
      }
      const rawType = res.headers['content-type'];
      const contentType = Array.isArray(rawType) ? rawType.join(', ') : (rawType ?? '');
      const bytes = await readBodyWithLimit(res);
      return { bytes, contentType };
    }
    throw new Error(`图片重定向次数超过 ${MAX_IMAGE_REDIRECTS} 次：${url}`);
  } catch (error) {
    if (timedOut) {
      throw new Error(`图片下载超时（${Math.round(timeoutMs / 1000)} 秒）：${url}`);
    }
    const message = error instanceof Error ? error.message : String(error);
    const noRetry = (error as { noRetry?: boolean }).noRetry === true;
    if (!noRetry && attempt < 3) {
      await new Promise((r) => setTimeout(r, 300 * attempt));
      return downloadImage(url, attempt + 1, timeoutMs, resolveHost);
    }
    throw new Error(`图片下载失败 ${url}：${message}`);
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

/** S-9：资产索引里的 entry.file 只能是资产目录下的单段文件名（不允许路径分隔符 / .. / 盘符）。 */
export function isSafeAssetFileName(file: unknown): file is string {
  if (typeof file !== 'string') return false;
  if (file.length === 0 || file.length > 255) return false;
  if (file.includes('\0') || file.includes('/') || file.includes('\\') || file.includes(':')) return false;
  if (file === '.' || file === '..') return false;
  if (path.isAbsolute(file) || path.basename(file) !== file) return false;
  return true;
}

/** 校验 entry.file 并返回资产目录内的绝对路径；不合法或符号链接逃逸返回 null。 */
export function resolveAssetFile(dir: string, file: unknown): string | null {
  if (!isSafeAssetFileName(file)) return null;
  const base = path.resolve(dir);
  const resolved = path.resolve(base, file);
  const rel = path.relative(base, resolved);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  if (existsSync(resolved)) {
    try {
      if (!isPathWithinRoot(realpathSync(base), realpathSync(resolved))) return null;
      if (!statSync(realpathSync(resolved)).isFile()) return null;
    } catch {
      return null;
    }
  }
  return resolved;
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

    // P2-10：只读兼容旧缓存，包括 build 脚本 tools/fenbi-shenlun-import.mjs 写的 .build/shenlun-assets
    const legacyDirs = [
      path.join(root, '.build', 'assets'),
      path.join(path.dirname(root), '.build', 'assets'),
      path.join(root, '.build', 'shenlun-assets'),
      path.join(path.dirname(root), '.build', 'shenlun-assets')
    ].filter((value, index, all) => all.indexOf(value) === index);

    const loadIndex = (dir: string, writable: boolean): void => {
      const indexPath = path.join(dir, 'index.json');
      if (!existsSync(indexPath)) return;
      try {
        const parsed: unknown = JSON.parse(readFileSync(indexPath, 'utf8'));
        if (!Array.isArray(parsed)) return;
        for (const raw of parsed) {
          if (typeof raw !== 'object' || raw === null) continue;
          const entry = raw as Partial<AssetEntry>;
          if (typeof entry.url !== 'string' || entry.url === '') continue;
          if (this.byUrl.has(entry.url)) continue;
          // S-9：index.json 是外部可改写的文件 —— 逐条校验 entry.file 必须是资产目录内的
          // 单段文件名，绝不让 `../../secret` / 绝对路径 / 符号链接 把任意本地文件读进来内嵌。
          // P2-13：构造期不再逐条 existsSync（实测索引 6 万+ 条会拖慢每次导入）；
          // 文件是否存在改为按需检查：ensure() 发现缺失会重新下载，dataUri() 读不到会明确报「未缓存」。
          const filePath = resolveAssetFile(dir, entry.file);
          if (filePath === null) continue;
          const file = entry.file as string;
          this.byUrl.set(entry.url, {
            url: entry.url,
            file,
            type: typeof entry.type === 'string' && entry.type !== '' ? entry.type : 'image/png',
            size: typeof entry.size === 'number' ? entry.size : 0,
            sha256: typeof entry.sha256 === 'string' ? entry.sha256 : '',
            dir: writable ? this.dir : dir
          });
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
      const filePath = resolveAssetFile(entry.dir, entry.file);
      if (filePath === null || !existsSync(filePath)) {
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
        const type = sniffImageMime(bytes, contentType, url);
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
    const filePath = resolveAssetFile(entry.dir, entry.file);
    if (filePath === null) throw new Error(`图片缓存路径不合法：${url}`);
    // P2-13：文件是否存在延迟到这里判断（构造期不做 O(n) 逐条 existsSync）
    if (!existsSync(filePath)) throw new Error(`图片未缓存：${url}`);
    const bytes = readFileSync(filePath);
    // 旧缓存索引可能把 BMP 记成 image/jpeg；读文件时按字节重新识别，避免继续产出解不出的 data URI。
    const type = sniffImageMime(bytes, entry.type, entry.url);
    return `data:${type};base64,${bytes.toString('base64')}`;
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

/**
 * P2-14：keypoint 名为空/全空白/非字符串时回退章节名，否则用 trim 后的考点名。
 * buildPaperDtos 与 buildSingleDto 两条构造路径共用同一实现。
 */
export function resolveSubModuleName(keypointName: unknown, chapterName: string): string {
  return typeof keypointName === 'string' && keypointName.trim() !== ''
    ? keypointName.trim()
    : chapterName;
}

/** P2-62：剥离 <script>/<style>/注释 与标签，图片转 data URI（纯函数，assets 可注入便于单测）。 */
export function htmlToMarkdown(html: string, assets: { dataUri(url: string): string }): string {
  if (typeof html !== 'string' || html.trim() === '') return '';
  let text = html;
  // P2-62：<script>/<style> 标签被无差别剥标签后会把脚本文本当正文保留，整块连内容一起删掉
  text = text.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
  text = text.replace(/<!--[\s\S]*?-->/g, '');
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

export function normalizeDifficulty(raw: unknown): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return 3;
  // P2-8：源 catalog 难度是 0-10 量纲（2,192/7,474 套 > 5）；旧 ceil(v*5/8) 把 6/7/8 全压成 5。
  // 改为线性铺满 1-5（1→1、2→2、3→2、4~6→3、7→8→4、9~10→5），保留区分度。
  return Math.min(5, Math.max(1, Math.round(1 + (value * 4) / 10)));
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
  /** P0-4：空题干/空解析被跳过的题目（不连累整卷） */
  skipped: Array<{ externalId: string; reason: string }>;
  /** 跳过坏题后的有效试卷（题量/章节/题号与实际入库一致；无跳过时与原卷相同） */
  paper: CatalogPaper;
}

/**
 * P0-4：按被跳过的原始题位（paper.questionIds 下标）收缩试卷元数据。
 * 章节题量同步减 1 并丢弃空章节，保证 Σchapters.questionCount === questionCount === paper_questions 行数，
 * 卷面题位（paperPosition）与章节分值分摊保持一致。
 */
function paperAfterSkipping(paper: CatalogPaper, skippedIndexes: ReadonlySet<number>): CatalogPaper {
  if (skippedIndexes.size === 0) return paper;
  const chapters = paper.chapters.map((chapter) => ({ ...chapter }));
  for (const index of skippedIndexes) {
    let cursor = 0;
    let target = chapters.length - 1;
    for (let i = 0; i < chapters.length; i += 1) {
      const count = chapters[i]?.questionCount ?? 0;
      if (index < cursor + count) {
        target = i;
        break;
      }
      cursor += count;
    }
    const chapter = chapters[target];
    if (chapter !== undefined && chapter.questionCount > 0) chapter.questionCount -= 1;
  }
  const questionIds = paper.questionIds.filter((_, index) => !skippedIndexes.has(index));
  return {
    ...paper,
    questionCount: questionIds.length,
    questionIds,
    chapters: chapters.filter((chapter) => chapter.questionCount > 0)
  };
}

async function buildPaperDtos(
  root: string,
  paper: CatalogPaper,
  assets: AssetStore,
  onlyExternalIds?: ReadonlySet<string>
): Promise<PaperBuildResult> {
  const file = jsonPathOf(root, paper);
  if (!existsSync(file)) throw new Error(`源 JSON 不存在：${file}`);
  const bundle = readSourceBundleAt(root, file);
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
  const skipped: Array<{ externalId: string; reason: string }> = [];
  const skippedIndexes = new Set<number>();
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
    const subModule = resolveSubModuleName(keypoints[index]?.[0]?.name, chapter.name);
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
    // P0-4：空题干/空解析不再中止整卷 —— 跳过该题并记警告，卷面题量/章节题量同步收缩，
    // 保证 upsertPaper 的 linked === questionCount 与 score 章节分摊一致。
    if (stem === '') {
      skipped.push({ externalId, reason: '题干为空' });
      skippedIndexes.add(index);
      warnings.push(`题目 ${externalId} 题干为空，已跳过`);
      continue;
    }
    if (explanation === '') {
      skipped.push({ externalId, reason: '解析为空' });
      skippedIndexes.add(index);
      warnings.push(`题目 ${externalId} 解析为空，已跳过`);
      continue;
    }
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
  const effectivePaper = paperAfterSkipping(paper, skippedIndexes);
  if (onlyExternalIds === undefined && dtos.length !== effectivePaper.questionCount) {
    throw new Error(`转换后题量 ${dtos.length} != 卷面题量 ${effectivePaper.questionCount}`);
  }
  return { dtos, warnings, skipped, paper: effectivePaper };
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

/** P2-19：源卷导入取消标志（source:cancelImport 置位；每套卷边界检查） */
let sourceImportCancelRequested = false;

export function requestSourceImportCancel(): void {
  sourceImportCancelRequested = true;
}

export function isSourceImportCancelRequested(): boolean {
  return sourceImportCancelRequested;
}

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
    withinReal(root, absolutePdf) &&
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
): Promise<{
  imported: number;
  skipped: number;
  dropped: number;
  droppedDetails: Array<{ externalId: string; reason: string }>;
}> {
  const imported = importedPaperMap(ctx);
  const existing =
    imported.get(sourcePaperDbId(paper.paperId)) ?? imported.get(`source:${paper.source}`);
  // 以入库时记录的有效题量判断是否已导入完整（P0-4 跳过坏题后 stored 题量 < catalog 原值）
  if (existing !== undefined && existing.linked >= existing.questionCount) {
    onQuestionProgress?.(paper.questionCount);
    return { imported: 0, skipped: existing.questionCount, dropped: 0, droppedDetails: [] };
  }
  const {
    dtos,
    skipped: droppedDetails,
    paper: effectivePaper
  } = await buildPaperDtos(root, paper, assets);
  for (const detail of droppedDetails) {
    console.warn(`[source] 「${paper.source}」跳过题目 ${detail.externalId}：${detail.reason}`);
  }
  if (dtos.length === 0 && paper.questionCount > 0) {
    throw new Error(
      `源卷「${paper.source}」全部 ${paper.questionCount} 道题均无法转换（空题干/空解析），未导入`
    );
  }
  for (const dto of dtos) {
    const error = validateDto(dto);
    if (error !== null) throw new Error(`题目 ${String(dto.externalId)} 校验失败：${error}`);
  }
  const summary = await executeImportAsync(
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
  upsertPaper(ctx, effectivePaper, byExternal, root);
  indexSinglePaper(ctx, root, paper);
  return {
    imported: summary.imported,
    skipped: summary.skipped,
    dropped: droppedDetails.length,
    droppedDetails
  };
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
  sourceImportCancelRequested = false;
  let cancelled = false;
  const catalog = readCatalog(root);
  const byId = new Map(catalog.papers.map((paper) => [paper.paperId, paper]));
  const assets = new AssetStore(root);
  const failures: SourceImportFailure[] = [];
  const warnings: string[] = [];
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
    if (sourceImportCancelRequested) {
      cancelled = true;
      emit(
        'cancelled',
        done - 1,
        '',
        `已取消：已导入 ${importedPapers} 套 / ${importedQuestions} 题，剩余 ${paperIds.length - done + 1} 套未处理`
      );
      break;
    }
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
      if (result.dropped > 0) {
        warnings.push(
          `「${paper.source}」跳过 ${result.dropped} 题：${result.droppedDetails
            .slice(0, 5)
            .map((detail) => `${detail.externalId}（${detail.reason}）`)
            .join('、')}${result.dropped > 5 ? ' 等' : ''}`
        );
      }
      if (result.imported > 0 || result.skipped + result.dropped >= paper.questionCount) {
        importedPapers += 1;
      }
      importedQuestions += result.imported;
      skippedQuestions += result.skipped;
      processedQuestions = baseProcessed + paper.questionCount;
      if (result.imported === 0) skippedPapers += 1;
      emit(
        'import',
        done,
        paper.source,
        `已完成「${paper.source}」：新入库 ${result.imported}，已存在 ${result.skipped} 题${
          result.dropped > 0 ? `，跳过坏题 ${result.dropped} 题` : ''
        }`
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
  if (!cancelled) {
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
      warnings,
      message,
      cancelled: false
    };
  }
  return {
    importedPapers,
    importedQuestions,
    skippedPapers,
    failedPapers,
    failures,
    warnings,
    message: `已取消：已导入 ${importedPapers} 套 / ${importedQuestions} 道新题，跳过 ${skippedQuestions} 道已存在题`,
    cancelled: true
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
  // P2-39：索引未完整建立（无 COMPLETE 标记）时不返回建立时间，避免界面显示「已建立」假象
  if (readKv(ctx, INDEX_COMPLETE_KEY) !== '1') return null;
  const value = readKv(ctx, INDEX_TIME_KEY);
  if (value === null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * 重建「粉笔题目 id -> 源 JSON」索引（只读 catalog + JSON，不写题目内容）。
 * - 行测：external_id = 裸数字 id，json_path 相对行测根，subject='xingce'；
 * - 申论：external_id = `shenlun-<id>`，json_path 相对申论根，subject='shenlun'（导语母题不入索引）。
 * 两个 subject 共用同一张表：申论带前缀后不再与行测 id 撞车（此前 13 个 id 撞车互相覆盖）。
 */
type SourceIndexRow = [string, SourceSubject, number, string, string, number, number];

/**
 * P2-12：读源 JSON 生成索引行（生成器：每产出一行才读下一题，避免先堆一个巨大数组）。
 * 同步/异步两个刷新入口共用，保证口径一致。
 */
function* collectCatalogIndexRows(
  catalogRoot: string,
  subject: SourceSubject,
  prefix: string,
  errors: string[],
  now: number
): Generator<SourceIndexRow> {
  const catalog = readCatalog(catalogRoot);
  for (const paper of catalog.papers) {
    const json = jsonPathOf(catalogRoot, paper);
    if (!existsSync(json)) continue;
    let bundle: SourceBundle;
    try {
      bundle = readSourceBundleAt(catalogRoot, json);
    } catch (error) {
      // 单个坏文件不能中止整个索引刷新：其余卷仍然可回源修复，坏卷在结果中明确列出。
      errors.push(`${paper.source}：${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const solutions = bundle.solutions.solutions;
    const subsMap = bundle.solutions.q2subQuestionIds ?? {};
    const positionById = new Map<number, number>();
    paper.questionIds.forEach((id, index) => positionById.set(Number(id), index));
    for (let i = 0; i < solutions.length; i += 1) {
      const question = solutions[i];
      if (question === undefined) continue;
      // 申论导语母题不是可作答题目，catalog 的 questionIds 也不含它们，不能入索引。
      if (subject === 'shenlun' && isShenlunParentPrompt(question, subsMap)) continue;
      yield [
        `${prefix}${String(question.id)}`,
        subject,
        paper.paperId,
        paper.source,
        path.relative(catalogRoot, json),
        positionById.get(Number(question.id)) ?? i,
        now
      ];
    }
  }
}

const SOURCE_INDEX_INSERT_SQL = `INSERT OR REPLACE INTO source_question_index
     (external_id, subject, paper_id, paper_source, json_path, question_index, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`;

function finishSourceIndex(
  ctx: DbContext,
  rows: ReadonlyArray<SourceIndexRow>,
  errors: string[],
  now: number
): { indexed: number; errors: string[] } {
  const insert = ctx.raw.prepare(SOURCE_INDEX_INSERT_SQL);
  ctx.raw.transaction(() => {
    ctx.raw.prepare('DELETE FROM source_question_index').run();
    for (const row of rows) insert.run(...row);
  })();
  writeKv(ctx, INDEX_TIME_KEY, String(now));
  writeKv(ctx, INDEX_COMPLETE_KEY, '1');
  // 总览缓存里带 indexedQuestions / indexBuiltAt —— 索引重建后必须失效，否则界面显示旧索引计数。
  overviewCache.clear();
  return { indexed: rows.length, errors };
}

/** 同步刷新索引（脚本/测试/内部 ensure 用；主进程 IPC 请走 refreshSourceIndexAsync 分片让出事件循环）。 */
export function refreshSourceIndex(ctx: DbContext): { indexed: number; errors: string[] } {
  const root = resolveSourceRoot(ctx);
  if (root === null) throw new Error('未找到源题库目录，无法建立索引');
  const now = Date.now();
  const errors: string[] = [];
  const rows: SourceIndexRow[] = [];
  for (const row of collectCatalogIndexRows(root, 'xingce', '', errors, now)) rows.push(row);
  const shenlunRoot = resolveShenlunRoot(ctx);
  if (shenlunRoot !== null) {
    try {
      for (const row of collectCatalogIndexRows(shenlunRoot, 'shenlun', 'shenlun-', errors, now)) {
        rows.push(row);
      }
    } catch (error) {
      // 申论 catalog 坏掉不能拖垮行测索引
      errors.push(`申论：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return finishSourceIndex(ctx, rows, errors, now);
}

/**
 * P2-12：异步刷新索引 —— 每累积约 200 行让出一次事件循环，读 7,474 套/1.8GB 源 JSON 时
 * 主进程不再被同步读盘+解析长时间阻塞（界面按钮/窗口拖动保持响应）；写库仍在单事务内原子完成。
 */
export async function refreshSourceIndexAsync(
  ctx: DbContext
): Promise<{ indexed: number; errors: string[] }> {
  const root = resolveSourceRoot(ctx);
  if (root === null) throw new Error('未找到源题库目录，无法建立索引');
  const now = Date.now();
  const errors: string[] = [];
  const rows: SourceIndexRow[] = [];
  const appendRows = async (
    catalogRoot: string,
    subject: SourceSubject,
    prefix: string
  ): Promise<void> => {
    for (const row of collectCatalogIndexRows(catalogRoot, subject, prefix, errors, now)) {
      rows.push(row);
      if (rows.length % 200 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    }
  };
  await appendRows(root, 'xingce', '');
  const shenlunRoot = resolveShenlunRoot(ctx);
  if (shenlunRoot !== null) {
    try {
      await appendRows(shenlunRoot, 'shenlun', 'shenlun-');
    } catch (error) {
      // 申论 catalog 坏掉不能拖垮行测索引
      errors.push(`申论：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return finishSourceIndex(ctx, rows, errors, now);
}

async function ensureSourceIndex(ctx: DbContext): Promise<void> {
  if (readKv(ctx, INDEX_COMPLETE_KEY) === '1' && countSourceIndex(ctx) > 0) return;
  await refreshSourceIndexAsync(ctx);
}

/**
 * 导入单套卷后增量更新源索引，避免已建索引里缺这套卷（回源修复找不到）。
 * subject='xingce'：裸 id + 行测根相对路径；subject='shenlun'：`shenlun-` 前缀 + 申论根相对路径（跳过导语母题）。
 */
function indexSinglePaper(
  ctx: DbContext,
  root: string,
  paper: CatalogPaper,
  subject: SourceSubject = 'xingce'
): void {
  const json = jsonPathOf(root, paper);
  if (!existsSync(json)) return;
  const bundle = readSourceBundleAt(root, json);
  const now = Date.now();
  const insert = ctx.raw.prepare(
    `INSERT OR REPLACE INTO source_question_index
     (external_id, subject, paper_id, paper_source, json_path, question_index, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  const positionById = new Map<number, number>();
  paper.questionIds.forEach((id, index) => positionById.set(Number(id), index));
  const subsMap = bundle.solutions.q2subQuestionIds ?? {};
  const prefix = subject === 'shenlun' ? 'shenlun-' : '';
  ctx.raw.transaction(() => {
    bundle.solutions.solutions.forEach((question, index) => {
      if (subject === 'shenlun' && isShenlunParentPrompt(question, subsMap)) return;
      insert.run(
        `${prefix}${String(question.id)}`,
        subject,
        paper.paperId,
        paper.source,
        path.relative(root, json),
        positionById.get(Number(question.id)) ?? index,
        now
      );
    });
  })();
  // P2-39：只有索引已完整建立时才更新「建立时间」；未建完时不能写出误导性的 builtAt
  if (readKv(ctx, INDEX_COMPLETE_KEY) === '1') writeKv(ctx, INDEX_TIME_KEY, String(now));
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
): {
  subject: string;
  paper_id: number;
  paper_source: string;
  json_path: string;
  question_index: number;
} | null {
  const row = ctx.raw
    .prepare(
      `SELECT subject, paper_id, paper_source, json_path, question_index
       FROM source_question_index WHERE external_id = ?`
    )
    .get(externalId) as
    | {
        subject: string;
        paper_id: number;
        paper_source: string;
        json_path: string;
        question_index: number;
      }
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
  const bundle = readSourceBundleAt(root, jsonPathOf(root, catalogPaper));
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
    // P2-14：与 buildPaperDtos 一致（trim 后为空回退章节名，不再保留空串/未 trim 名称）
    subModule: resolveSubModuleName(bundle.keypoints[index]?.[0]?.name, chapter.name),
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
  // 按 subject 路由：申论题的索引行 subject='shenlun'（external_id 带 shenlun- 前缀），
  // 其 json_path 相对申论根（P0-2）；行测题用行测根 + 行测 catalog（保持原逻辑）。
  const subject: SourceSubject =
    indexRow.subject === 'shenlun' || externalId.startsWith('shenlun-') ? 'shenlun' : 'xingce';
  let effectiveRoot = root;
  let effectiveCatalog = catalog;
  if (subject === 'shenlun') {
    const shenlunRoot = resolveShenlunRoot(ctx);
    if (shenlunRoot === null) {
      return issues.map((field) =>
        repairLog(ctx, {
          questionId: row.id,
          externalId,
          field,
          before: '',
          after: '',
          sourceFile: indexRow.json_path,
          status: 'unresolved',
          message: '未找到申论源题库目录（历年试卷/题库/申论/catalog.json）'
        })
      );
    }
    try {
      effectiveCatalog = readCatalog(shenlunRoot);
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
          message: `申论 catalog.json 不可读：${error instanceof Error ? error.message : String(error)}`
        })
      );
    }
    effectiveRoot = shenlunRoot;
  }
  const catalogPaper = effectiveCatalog.papers.find((p) => p.paperId === indexRow.paper_id);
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
  let bundle: SourceBundle;
  try {
    // S-8：json_path 来自 source_question_index，读盘前复检包含关系（防 ../、绝对路径、符号链接逃逸）。
    const jsonFile = resolveIndexedJsonPath(effectiveRoot, indexRow.json_path);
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
  // 申论源 JSON 的题目 id 是裸数字，questions.external_id 带 shenlun- 前缀 —— 比较时必须剥前缀。
  const sourceId = subject === 'shenlun' ? externalId.replace(/^shenlun-/, '') : externalId;
  const sourceQuestion = bundle.solutions.solutions.find((q) => String(q.id) === sourceId);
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
    if (subject === 'shenlun') {
      // 申论没有单题转换函数：整卷转换后按 externalId 取回目标题（导语母题已被跳过）。
      const shenlunBuilt = await buildShenlunDtos(
        effectiveRoot,
        catalogPaper,
        new AssetStore(effectiveRoot)
      );
      const matched = shenlunBuilt.dtos.find((item) => String(item.externalId) === externalId);
      if (matched === undefined) {
        return issues.map((field) =>
          repairLog(ctx, {
            questionId: row.id,
            externalId,
            field,
            before: '',
            after: '',
            sourceFile: indexRow.json_path,
            status: 'unresolved',
            message: `申论源 JSON 转换结果中没有题目 ${externalId}`
          })
        );
      }
      dto = matched;
    } else {
      dto = await buildSingleDto(
        root,
        catalogPaper,
        sourceQuestion,
        indexRow.question_index,
        assets
      );
    }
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
  await ensureSourceIndex(ctx);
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

/** 申论试卷的数据库 id：`fenbi-shenlun-<paperId>` 或 `shenlun-<paperId>` */
const SHENLUN_PAPER_ID = /^(?:fenbi-)?shenlun-(\d+)$/;

/** 申论卷在申论 catalog 里按 paperId 直查（其 json 相对申论根，pdf 也相对申论根）。 */
function shenlunCatalogPaperFor(ctx: DbContext, paperId: string): CatalogPaper | null {
  const match = SHENLUN_PAPER_ID.exec(paperId);
  if (match === null) return null;
  const root = resolveShenlunRoot(ctx);
  if (root === null) return null;
  let catalog: SourceCatalog;
  try {
    catalog = readCatalog(root);
  } catch {
    return null;
  }
  const id = Number(match[1]);
  return catalog.papers.find((paper) => paper.paperId === id) ?? null;
}

function catalogPaperFor(ctx: DbContext, paperId: string): CatalogPaper | null {
  // 申论卷不进行测 catalog 按 source 匹配（防错开成同 source 的行测 PDF）
  if (SHENLUN_PAPER_ID.test(paperId)) return null;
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
    await ensureSourceIndex(ctx);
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
  const { dtos, paper: effectivePaper } = await buildPaperDtos(root, catalogPaper, assets);
  const effectiveExpected = effectivePaper.questionCount;
  const missingSet = new Set(missing);
  const missingDtos = dtos.filter((dto) => missingSet.has(String(dto.externalId)));
  const summary = await executeImportAsync(ctx, missingDtos, 'skip', null, true, {
    sourceFile: `source-library:${catalogPaper.folder}/${jsonFileNameOf(catalogPaper)}`,
    format: 'json'
  });
  if (summary.failed.length > 0) {
    return {
      expected: effectiveExpected,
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
  upsertPaper(ctx, effectivePaper, byExternal, root);
  const after = ctx.raw
    .prepare('SELECT COUNT(*) AS c FROM paper_questions WHERE paper_id = ?')
    .get(paperId) as { c: number };
  const fieldRepair = await repairPaperQuestionFields(ctx, paperId);
  const linkRepaired = after.c - linkedRows.c;
  return {
    expected: effectiveExpected,
    linked: after.c,
    repaired: linkRepaired + fieldRepair.repaired,
    message:
      after.c >= effectiveExpected
        ? fieldRepair.message
        : `补回后仍缺 ${effectiveExpected - after.c} 题${fieldRepair.message !== null ? `；${fieldRepair.message}` : ''}`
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

  // 纵深加固：所有分支统一用 withinReal（存在 + 词法在根内 + realpath 仍在根内 + 常规文件），
  // 根内目录 junction / 符号链接指向根外 PDF 一律拒绝。返回值仍用原 candidate。
  // 本地/仓库导入包：PDF 已复制到 userData/content-assets/<packId>/ 下
  const contentAssetsRoot = path.join(app.getPath('userData'), 'content-assets');
  if (normalized.startsWith('content-assets/')) {
    const candidate = path.join(app.getPath('userData'), ...normalized.split('/'));
    return withinReal(contentAssetsRoot, candidate) ? candidate : null;
  }

  // 内置包：内容包里存的是包内相对路径（pdf/xxx.pdf）。必须搜索**全部**包，
  // 旧实现只看题量最大的包，申论（较小包）的原卷 PDF 永远打不开。
  if (isSafeRelative(normalized)) {
    for (const bundled of listBundledPackDirs()) {
      const candidate = path.join(bundled, ...normalized.split('/'));
      if (withinReal(bundled, candidate)) return candidate;
    }
  }

  // 按科目选根：申论卷走申论 catalog（id 直查），行测卷走行测 catalog
  const isShenlun = SHENLUN_PAPER_ID.test(paperId);
  const root = isShenlun ? resolveShenlunRoot(ctx) : resolveSourceRoot(ctx);
  if (root !== null) {
    const catalogPaper = isShenlun
      ? shenlunCatalogPaperFor(ctx, paperId)
      : catalogPaperFor(ctx, paperId);
    const catalogPdf =
      typeof catalogPaper?.pdfFile === 'string' ? catalogPaper.pdfFile.trim() : '';
    if (catalogPaper !== null && catalogPdf !== '' && isSafeRelative(catalogPdf)) {
      const candidate = pdfPathOf(root, catalogPaper);
      if (candidate !== null && withinReal(root, candidate)) return candidate;
      // 旧库可能保存了绝对路径：只有它仍位于**当前**源题库目录内才接受，
      // 换根目录后不会再打开旧目录里的过期 PDF。
      const absolute = path.resolve(pdfFile);
      if (path.isAbsolute(pdfFile) && withinReal(root, absolute)) {
        return absolute;
      }
    }
  }
  // 兼容旧库：没有 catalog 归属时，绝对路径必须位于当前源题库根（或内容资产库）内。
  if (path.isAbsolute(pdfFile)) {
    if (root !== null && withinReal(root, pdfFile)) return pdfFile;
    if (withinReal(contentAssetsRoot, pdfFile)) return pdfFile;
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
    // 纵深加固：用 isValidSourceRoot（目录 + catalog 为常规文件 + realpath 不逃出根）
    if (isValidSourceRoot(sibling)) return sibling;
  }
  // 用户显式设置过源题库根（app_kv 的 source.library.root）或环境变量 GONGKAO_SOURCE_LIBRARY_ROOT：
  // 只认「与行测根同级的申论」，不再回退到 cwd —— 否则选了自定义题库（含测试夹具）后还会去读
  // 仓库里真实的 历年试卷/题库/申论，索引/修复会串到另一套题库。
  const envRoot = process.env['GONGKAO_SOURCE_LIBRARY_ROOT'] ?? '';
  if (readKv(_ctx, ROOT_KEY) !== null || envRoot.trim() !== '') return null;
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
    if (isValidSourceRoot(candidate)) return candidate;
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
  const bundle = readSourceBundleAt(root, file);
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
  return { dtos, warnings, skipped: [], paper };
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
  // F-13：地区 / 难度筛选与行测路径 passes() 同口径（catalog difficulty 与行测同一 0-10 量纲直接比较）。
  const shenlunRegions =
    config.regions !== undefined && config.regions.length > 0 ? new Set(config.regions) : null;
  const candidates = catalog.papers
    .filter((paper) => paper.questionCount > 0)
    .filter((paper) => config.yearFrom === undefined || paper.year >= config.yearFrom)
    .filter((paper) => shenlunRegions === null || shenlunRegions.has(paper.region))
    .filter(
      (paper) => config.difficultyMin === undefined || paper.difficulty >= config.difficultyMin
    )
    .filter(
      (paper) => config.difficultyMax === undefined || paper.difficulty <= config.difficultyMax
    )
    .map((paper) => {
      const age = Math.max(0, nowYear - paper.year);
      const weight = age <= 10 ? 12 - age : 1;
      return { paper, key: Math.pow(Math.max(rng(), Number.MIN_VALUE), 1 / weight) };
    })
    .sort((a, b) => b.key - a.key)
    .map((entry) => entry.paper);

  // 避重集合与行测一致：avoidDone（避开全部做过的题，抽不满时可放宽）优先；
  // 否则 excludeRecentDays 是硬过滤（近 N 天作答过的题不抽），不做第二轮放宽。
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
                .all(Date.now() - config.excludeRecentDays * 24 * 60 * 60 * 1000) as Array<{
                id: string;
              }>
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

  // 第一轮避开做过的题；仅 avoidDone 模式允许第二轮放宽（尽量避开、不绝对）；
  // excludeRecentDays 是硬过滤，不做第二轮。
  const avoidRounds: boolean[] = config.avoidDone === true ? [false, true] : [false];
  for (const allowDone of avoidRounds) {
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
  // P2-69：未知模块不能因 indexOf(-1) 排到最前；统一排到已知模块之后（保持稳定顺序）
  const orderOf = (module: unknown): number => {
    const index = shenlunOrder.indexOf(String(module));
    return index < 0 ? shenlunOrder.length : index;
  };
  selected.sort((a, b) => orderOf(a.module) - orderOf(b.module));

  const summary = await executeImportAsync(ctx, selected, 'skip', null, true, {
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
  // P2-36：按实际选中的题目统计难度分布与预计用时（旧实现硬编码 {easy:0,...} 与每题 25 分钟）
  const difficultyDistribution: Record<string, number> = { easy: 0, medium: 0, hard: 0 };
  // 申论整卷 150 分钟（9,000 秒）/ 5 题 ≈ 每题 1,800 秒，按选中题数均摊作为预估用时
  const shenlunSecondsPerQuestion = Math.round((150 * 60) / Math.max(1, requestedTotal));
  let totalTimeEstimateSeconds = 0;
  for (const dto of selected) {
    const module = String(dto.module);
    moduleDistribution[module] = (moduleDistribution[module] ?? 0) + 1;
    const subModule = String(dto.subModule ?? '');
    if (subModule !== '') subModuleDistribution[subModule] = (subModuleDistribution[subModule] ?? 0) + 1;
    const difficulty = Number(dto.difficulty);
    const bucket = difficulty <= 2.5 ? 'easy' : difficulty >= 4 ? 'hard' : 'medium';
    difficultyDistribution[bucket] = (difficultyDistribution[bucket] ?? 0) + 1;
    totalTimeEstimateSeconds += shenlunSecondsPerQuestion;
  }

  return {
    questionIds,
    meta: {
      moduleDistribution,
      subModuleDistribution,
      difficultyDistribution,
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
  const summary = await executeImportAsync(ctx, dtos, 'skip', null, true, {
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
  indexSinglePaper(ctx, root, paper, 'shenlun');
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
      bundle = readSourceBundleAt(root, jsonPathOf(root, paper));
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
      // P2-64：无论是否配置了 subModuleCounts 都解析宽口径子模块，供 subModuleDistribution 统计
      const subModule = broadSubModule(module, bundle.keypoints[index]?.[0]?.name);
      if (targetForModule !== undefined) {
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
      const { dtos, skipped } = await buildPaperDtos(root, paper, assets, new Set(externalIds));
      if (skipped.length > 0) {
        warnings.push(
          `「${paper.source}」跳过 ${skipped.length} 题：${skipped
            .slice(0, 5)
            .map((detail) => `${detail.externalId}（${detail.reason}）`)
            .join('、')}`
        );
      }
      const summary = await executeImportAsync(ctx, dtos, 'skip', null, true, {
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
