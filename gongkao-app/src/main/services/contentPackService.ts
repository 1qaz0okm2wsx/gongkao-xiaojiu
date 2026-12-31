/**
 * services/contentPackService.ts — 题库内容包校验 / 导入 / 内置内容包自动导入。
 *
 * 内容包结构（见 历年试卷/题库/内容包说明.md）：
 *   <packDir>/manifest.json + 一个或多个 QuestionImportDto[] 分片
 *
 * 安全原则：
 * - 校验阶段绝不写库：manifest / 路径 / sha256 / 题目结构全部通过后才开始导入；
 * - 分片路径必须位于包目录内（防 `../` 路径穿越与符号链接越界）；
 * - 导入策略固定为 skip：重复导入不覆盖已有题干 / 答案 / 解析 / 标签 / 作答记录；
 * - 取消只发生在分片之间，已导入的分片保留，不破坏已有题目。
 */
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync
} from 'node:fs';
import path from 'node:path';
import { eq, inArray } from 'drizzle-orm';
import { app } from 'electron';
import { CONTENT_PACK_DIR_NAME, DEV_CONTENT_PACK_DIR_NAME, KV_KEY_CONTENT_PACK_PREFIX } from '@shared/constants';
import type {
  ContentImportOptions,
  ContentImportResult,
  ContentPackManifest,
  ContentPackPaper,
  ContentPackShard,
  ContentPackState,
  ContentPackView,
  ContentProgress,
  QuestionImportDto
} from '@shared/types';
import { closeDb, getDb, resolveDatabasePath, type DbContext } from '@main/db/client';
import { appKv, paperQuestions, papers, questions } from '@main/db/schema';
import { jsonValueToDto } from './csv';
import { computeDtoFingerprint } from './fingerprint';
import { executeImportAsync } from './importer';
import { writeUserDataConflict } from './userDataConflict';
import {
  DEFAULT_CONTENT_PACK_LIMITS,
  formatMb,
  type ContentPackLimits
} from './contentPackLimits';
import { resolveRealFileWithin } from './pathSafety';
import { probeDatabaseHealth } from './recoveryService';

/** 校验通过的内容包（供导入阶段直接复用，避免重复读盘） */
interface VerifiedPack {
  manifest: ContentPackManifest;
  shards: QuestionImportDto[][];
  /** 内容包根目录（解析/持久化包内 PDF 用） */
  root: string;
}

/* ============================== 取消标志 ============================== */

let cancelRequested = false;

/** 请求取消当前内容包校验 / 导入（由 content:cancel handler 调用） */
export function requestContentCancel(): void {
  cancelRequested = true;
}

/** 是否已请求取消（GitHub 下载代理在分片下载循环中轮询） */
export function isContentCancelRequested(): boolean {
  return cancelRequested;
}

/** 每个顶层操作开始时重置取消标志 */
function resetContentCancel(): void {
  cancelRequested = false;
}

/**
 * 用户发起新的顶层内容包操作时调用：清除上一次操作遗留的取消标志。
 * 否则一次「取消」会让本次进程内后续的恢复/仓库导入永久返回「已取消」，
 * 只有重启应用才能重试。
 */
export function beginContentOperation(): void {
  resetContentCancel();
}

/* ============================== 顶层操作互斥 ============================== */

/**
 * 内容包顶层操作（内置包导入 / 本地包导入 / 仓库下载导入 / 全量恢复）单飞互斥。
 *
 * 为什么必须互斥：这些操作都可能「关闭连接 → 隔离旧库 → 建新库」，并发时
 * 两条恢复流程会同时 rename 同一个 db 文件，后写的一方把先写的一方数据覆盖。
 * 取消标志是全模块共享的，互斥后同一时刻只有一个操作在跑，取消语义才成立。
 *
 * 排队语义：ensureBundled 会在启动时自动调用，用户随后点击「选择内容包」时
 * 应等待而不是并发写库；但界面不能无反馈地卡住，因此 handler 层会先用
 * `isContentLockHeld()` 给出可读提示。
 */
let contentLockTail: Promise<void> = Promise.resolve();
let contentLockHeld = false;

export function isContentLockHeld(): boolean {
  return contentLockHeld;
}

export function withContentLock<T>(run: () => Promise<T>): Promise<T> {
  const start = contentLockTail.then(async () => {
    contentLockHeld = true;
    try {
      return await run();
    } finally {
      contentLockHeld = false;
    }
  });
  // 无论成功失败，队列都要继续前进；错误由 start 的调用方接收。
  contentLockTail = start.then(
    () => undefined,
    () => undefined
  );
  return start;
}

/* ============================== 内置内容包定位 ============================== */

function isPackagedSafely(): boolean {
  try {
    return app.isPackaged === true;
  } catch {
    return false;
  }
}

/**
 * 内置内容包根目录：
 * - 打包态：process.resourcesPath/content-packs（electron-builder extraResources）
 * - 开发态：app.getAppPath()/历年试卷/题库/.build/发布包（题库内构建缓存）
 * - Node 模式（测试桩 / 打包验证加载 main bundle）：回退到 process.cwd()/历年试卷/题库/.build/发布包
 */
export function bundledContentPackRoot(): string {
  // 测试 / 打包验证可用环境变量显式指定内容包根目录（不改变生产行为）
  const override = process.env['GONGKAO_CONTENT_PACK_ROOT'];
  if (override !== undefined && override.length > 0) {
    return override;
  }
  if (isPackagedSafely()) {
    const resourcesPath =
      typeof process.resourcesPath === 'string' && process.resourcesPath.length > 0
        ? process.resourcesPath
        : path.dirname(process.execPath);
    return path.join(resourcesPath, CONTENT_PACK_DIR_NAME);
  }
  try {
    const appPath = app.getAppPath();
    if (typeof appPath === 'string' && appPath.length > 0) {
      return path.join(appPath, DEV_CONTENT_PACK_DIR_NAME);
    }
  } catch {
    // Electron app 不可用（纯 Node 环境）：走下面的 cwd 兜底
  }
  return path.join(process.cwd(), DEV_CONTENT_PACK_DIR_NAME);
}

/** 列出内置内容包根目录下所有「含 manifest.json」的子目录（按名称排序） */
export function listBundledPackDirs(): string[] {
  const root = bundledContentPackRoot();
  if (!existsSync(root)) return [];
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(root, entry.name))
    .filter((dir) => existsSync(path.join(dir, 'manifest.json')))
    .sort((a, b) => a.localeCompare(b));
}

/** 选题量最大的内置包目录（manifest 无法解析的目录会被跳过） */
export function getBundledPackDirectory(): string | null {
  let best: { dir: string; count: number } | null = null;
  for (const dir of listBundledPackDirs()) {
    try {
      const manifest = readManifestFile(dir);
      if (best === null || manifest.questionCount > best.count) {
        best = { dir, count: manifest.questionCount };
      }
    } catch {
      // 坏包不应阻断其他内置包
    }
  }
  return best?.dir ?? null;
}

/** 内置内容包概览（供恢复页 / 启动门禁展示） */
export function getBundledPackView(): ContentPackView | null {
  const dir = getBundledPackDirectory();
  if (dir === null) return null;
  try {
    const manifest = readManifestFile(dir);
    return {
      packId: manifest.packId,
      name: manifest.name,
      version: manifest.version,
      questionCount: manifest.questionCount,
      source: 'bundled'
    };
  } catch {
    return null;
  }
}

/**
 * 任何一个内置包没落库/版本不符/卷题关联不完整 → true。
 * App 用它决定是否后台补齐，覆盖「上次导入中途退出留下半个库」的场景。
 */
export function bundledPacksNeedImport(ctx: DbContext): boolean {
  for (const dir of listBundledPackDirs()) {
    let manifest: ContentPackManifest;
    try {
      manifest = readManifestFile(dir);
    } catch {
      return true;
    }
    const state = readPackState(ctx, manifest.packId);
    if (
      state === null ||
      state.version !== manifest.version ||
      state.questionCount !== manifest.questionCount ||
      !bundledPackStillComplete(ctx, manifest)
    ) {
      return true;
    }
  }
  return false;
}

/** 所有内置内容包概览（按目录名排序）。 */
export function getBundledPackViews(): ContentPackView[] {
  const views: ContentPackView[] = [];
  for (const dir of listBundledPackDirs()) {
    try {
      const manifest = readManifestFile(dir);
      views.push({
        packId: manifest.packId,
        name: manifest.name,
        version: manifest.version,
        questionCount: manifest.questionCount,
        source: 'bundled'
      });
    } catch {
      // 坏包不应阻断其他内置包
    }
  }
  return views;
}

/** 已落库的全部内容包状态（供启动后判断“所有内置包都导完了”）。 */
export function getImportedPackStates(ctx: DbContext): ContentPackState[] {
  const rows = ctx.raw
    .prepare('SELECT value FROM app_kv WHERE key LIKE ?')
    .all(`${KV_KEY_CONTENT_PACK_PREFIX}%`) as Array<{ value: string }>;
  return rows
    .map((row) => parsePackState(row.value))
    .filter((state): state is ContentPackState => state !== null);
}

/* ============================== manifest 校验 ============================== */

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Windows 记事本保存的 UTF-8 文件可能带 BOM；JSON.parse 会把 BOM 当成非法字符 */
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function readManifestFile(
  dir: string,
  limits: ContentPackLimits = DEFAULT_CONTENT_PACK_LIMITS
): ContentPackManifest {
  const manifestPath = path.join(dir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    throw new Error(`内容包缺少 manifest.json：${dir}`);
  }
  // S-10：manifest 是不可信输入，先按字节上限前置拒绝，避免整读 + JSON.parse 撑爆主进程堆
  const manifestStat = statSync(manifestPath);
  if (!manifestStat.isFile()) {
    throw new Error(`内容包 manifest.json 不是普通文件：${dir}`);
  }
  if (manifestStat.size > limits.maxManifestBytes) {
    throw new Error(
      `manifest.json 过大（${formatMb(manifestStat.size)} > ${formatMb(limits.maxManifestBytes)} 上限）`
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(readFileSync(manifestPath, 'utf8')));
  } catch {
    throw new Error('内容包 manifest.json 不是合法 JSON');
  }
  return validateManifest(parsed, limits);
}

/**
 * S-3：packId 会被拼进 userData/content-assets/<packId>/ 的落盘路径，必须限制为安全的单段名
 * （不允许路径分隔符、..、绝对路径、Windows 尾部点/空格等），否则可路径穿越写出 user-data 之外。
 */
export function isValidContentPackId(packId: string): boolean {
  return (
    /^[A-Za-z0-9._-]{1,80}$/.test(packId) &&
    packId !== '.' &&
    packId !== '..' &&
    !packId.endsWith('.')
  );
}

function validateManifest(
  value: unknown,
  limits: ContentPackLimits = DEFAULT_CONTENT_PACK_LIMITS
): ContentPackManifest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('manifest.json 根节点必须是对象');
  }
  const record = value as Record<string, unknown>;

  if (record['format'] !== 'gongkao-content-pack') {
    throw new Error('manifest.json 的 format 不是 gongkao-content-pack');
  }
  if (record['formatVersion'] !== 1) {
    throw new Error('manifest.json 的 formatVersion 必须为 1');
  }

  const packId = record['packId'];
  if (typeof packId !== 'string' || packId.trim().length === 0) {
    throw new Error('manifest.json 缺少有效的 packId');
  }
  if (!isValidContentPackId(packId)) {
    throw new Error(
      'manifest.json 的 packId 不合法（仅允许 1-80 位字母/数字/._-，且不能是 . 或 .. 或以 . 结尾）'
    );
  }
  const version = record['version'];
  if (typeof version !== 'string' || version.trim().length === 0) {
    throw new Error('manifest.json 缺少有效的 version');
  }

  const questionCount = record['questionCount'];
  if (
    typeof questionCount !== 'number' ||
    !Number.isInteger(questionCount) ||
    questionCount <= 0
  ) {
    throw new Error('manifest.json 的 questionCount 必须为正整数');
  }
  // S-10：题量 / 分片数 / 单分片题量上限
  if (questionCount > limits.maxQuestions) {
    throw new Error(`manifest.json 题量过大（${questionCount} > ${limits.maxQuestions} 上限）`);
  }

  const shardsRaw = record['shards'];
  if (!Array.isArray(shardsRaw) || shardsRaw.length === 0) {
    throw new Error('manifest.json 缺少分片清单');
  }
  if (shardsRaw.length > limits.maxShards) {
    throw new Error(
      `manifest.json 分片数量过多（${shardsRaw.length} > ${limits.maxShards} 上限）`
    );
  }

  const shards: ContentPackShard[] = shardsRaw.map((item, index) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new Error(`manifest.json 第 ${index + 1} 个分片定义不是对象`);
    }
    const shard = item as Record<string, unknown>;
    const file = shard['file'];
    if (typeof file !== 'string' || file.trim().length === 0) {
      throw new Error(`manifest.json 第 ${index + 1} 个分片缺少 file`);
    }
    const count = shard['count'];
    if (typeof count !== 'number' || !Number.isInteger(count) || count <= 0) {
      throw new Error(`manifest.json 分片 ${file} 的 count 必须为正整数`);
    }
    if (count > limits.maxShardQuestions) {
      throw new Error(
        `manifest.json 分片 ${file} 的 count 过大（${count} > ${limits.maxShardQuestions} 上限）`
      );
    }
    const sha256 = shard['sha256'];
    if (typeof sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(sha256)) {
      throw new Error(`manifest.json 分片 ${file} 的 sha256 不合法`);
    }
    return { file, count, sha256 };
  });

  const shardTotal = shards.reduce((sum, shard) => sum + shard.count, 0);
  if (shardTotal !== questionCount) {
    throw new Error(
      `manifest.json 题量不一致：questionCount=${questionCount}，分片合计=${shardTotal}`
    );
  }

  const papersRaw = record['papers'];
  let papersList: ContentPackPaper[] | undefined;
  if (papersRaw !== undefined) {
    if (!Array.isArray(papersRaw)) throw new Error('manifest.json 的 papers 必须是数组');
    if (papersRaw.length > limits.maxPapers) {
      throw new Error(
        `manifest.json 试卷数量过多（${papersRaw.length} > ${limits.maxPapers} 上限）`
      );
    }
    papersList = papersRaw.map((item, index) => {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        throw new Error(`manifest.json 第 ${index + 1} 套试卷不是对象`);
      }
      const paper = item as Record<string, unknown>;
      const id = paper['id'];
      const source = paper['source'];
      const year = paper['year'];
      const region = paper['region'];
      const examType = paper['examType'];
      const variant = paper['variant'];
      const difficulty = paper['difficulty'];
      const paperQuestionCount = paper['questionCount'];
      if (typeof id !== 'string' || id.trim() === '') throw new Error(`试卷 #${index + 1} 缺少 id`);
      if (typeof source !== 'string' || source.trim() === '') {
        throw new Error(`试卷 ${id} 缺少 source`);
      }
      if (/粉笔|网友回忆版/.test(source)) {
        throw new Error(`试卷 ${id} 的 source 含粉笔标记：${source}`);
      }
      if (typeof year !== 'number' || !Number.isInteger(year)) throw new Error(`试卷 ${id} 的 year 不合法`);
      if (typeof region !== 'string') throw new Error(`试卷 ${id} 的 region 不合法`);
      if (typeof examType !== 'string') throw new Error(`试卷 ${id} 的 examType 不合法`);
      if (typeof variant !== 'string') throw new Error(`试卷 ${id} 的 variant 不合法`);
      if (typeof difficulty !== 'number' || difficulty < 0 || difficulty > 5) {
        throw new Error(`试卷 ${id} 的 difficulty 不合法`);
      }
      if (
        typeof paperQuestionCount !== 'number' ||
        !Number.isInteger(paperQuestionCount) ||
        paperQuestionCount <= 0
      ) {
        throw new Error(`试卷 ${id} 的 questionCount 不合法`);
      }
      const chaptersRaw = paper['chapters'];
      if (!Array.isArray(chaptersRaw)) throw new Error(`试卷 ${id} 缺少 chapters`);
      if (chaptersRaw.length > limits.maxPaperChapters) {
        throw new Error(
          `试卷 ${id} 章节数量过多（${chaptersRaw.length} > ${limits.maxPaperChapters} 上限）`
        );
      }
      const chapters = chaptersRaw.map((chapter, chapterIndex) => {
        if (typeof chapter !== 'object' || chapter === null || Array.isArray(chapter)) {
          throw new Error(`试卷 ${id} 第 ${chapterIndex + 1} 个章节不是对象`);
        }
        const c = chapter as Record<string, unknown>;
        const cName = c['name'];
        const cCount = c['questionCount'];
        if (typeof cName !== 'string' || cName.trim() === '') {
          throw new Error(`试卷 ${id} 第 ${chapterIndex + 1} 个章节缺少 name`);
        }
        if (typeof cCount !== 'number' || !Number.isInteger(cCount) || cCount < 0) {
          throw new Error(`试卷 ${id} 章节 ${cName} 的 questionCount 不合法`);
        }
        return {
          name: cName,
          questionCount: cCount,
          timeSeconds: typeof c['timeSeconds'] === 'number' ? c['timeSeconds'] : undefined,
          presetScore: typeof c['presetScore'] === 'number' ? c['presetScore'] : undefined,
          desc: typeof c['desc'] === 'string' ? c['desc'] : undefined
        };
      });
      const chapterTotal = chapters.reduce((sum, c) => sum + c.questionCount, 0);
      if (chapterTotal !== paperQuestionCount) {
        throw new Error(`试卷 ${id} 章节题量 ${chapterTotal} != questionCount ${paperQuestionCount}`);
      }
      const questionIdsRaw = paper['questionIds'];
      if (!Array.isArray(questionIdsRaw)) throw new Error(`试卷 ${id} 缺少 questionIds`);
      if (questionIdsRaw.length > limits.maxPaperQuestions) {
        throw new Error(
          `试卷 ${id} 的 questionIds 数量过多（${questionIdsRaw.length} > ${limits.maxPaperQuestions} 上限）`
        );
      }
      const questionIds = questionIdsRaw.map((qid) => {
        if (typeof qid === 'string' && qid !== '') return qid;
        if (typeof qid === 'number' && Number.isFinite(qid)) return String(qid);
        throw new Error(`试卷 ${id} 的 questionIds 含非法值`);
      });
      if (questionIds.length !== paperQuestionCount) {
        throw new Error(`试卷 ${id} questionIds 数量 ${questionIds.length} != questionCount ${paperQuestionCount}`);
      }
      const pdfFileRaw = paper['pdfFile'];
      if (typeof pdfFileRaw === 'string' && pdfFileRaw !== '') {
        const normalized = pdfFileRaw.replace(/\\/g, '/');
        if (
          path.isAbsolute(pdfFileRaw) ||
          normalized.split('/').includes('..') ||
          !normalized.toLowerCase().endsWith('.pdf')
        ) {
          throw new Error(`内容包试卷 pdfFile 必须是包内 .pdf 相对路径：${pdfFileRaw}`);
        }
      }
      const pdfFile =
        typeof pdfFileRaw === 'string' && pdfFileRaw !== '' ? pdfFileRaw : null;
      return {
        id,
        source,
        year,
        region,
        examType,
        variant,
        difficulty,
        questionCount: paperQuestionCount,
        chapters,
        pdfFile,
        questionIds
      };
    });
    if (papersList.length === 0) throw new Error('manifest.json 的 papers 不能为空数组');
  }

  const name = record['name'];
  const createdAt = record['createdAt'];
  const seedOnly = record['seedOnly'];
  return {
    format: 'gongkao-content-pack',
    formatVersion: 1,
    packId,
    name: typeof name === 'string' && name.length > 0 ? name : packId,
    version,
    createdAt: typeof createdAt === 'string' ? createdAt : '',
    questionCount,
    shards,
    ...(papersList !== undefined ? { papers: papersList } : {}),
    ...(seedOnly === true ? { seedOnly: true } : {})
  };
}

/* ============================== 分片路径 / 校验 ============================== */

/** 解析分片绝对路径并确保它位于包目录内（防 ../ 与符号链接越界） */
function resolveShardPath(root: string, file: string): string {
  if (file.length === 0 || path.isAbsolute(file)) {
    throw new Error(`分片路径不合法：${file}`);
  }
  const resolved = path.resolve(root, file);
  const relative = path.relative(root, resolved);
  if (relative.length === 0 || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`分片路径越界：${file}`);
  }
  // 符号链接可能把包内路径指向包外：存在时再做一次真实路径包含校验
  if (existsSync(resolved)) {
    const realRoot = realpathSync(root);
    const realFile = realpathSync(resolved);
    const realRelative = path.relative(realRoot, realFile);
    if (realRelative.startsWith('..') || path.isAbsolute(realRelative)) {
      throw new Error(`分片路径越界：${file}`);
    }
  }
  return resolved;
}

/** 读取并校验单个分片，返回 DTO 数组（不缓存）。 */
function loadShardDtos(
  root: string,
  shard: ContentPackManifest['shards'][number],
  limits: ContentPackLimits = DEFAULT_CONTENT_PACK_LIMITS
): QuestionImportDto[] {
  const shardPath = resolveShardPath(root, shard.file);
  if (!existsSync(shardPath)) {
    throw new Error(`分片文件不存在：${shard.file}`);
  }
  // S-10：分片是不可信输入，读盘前按字节上限拒绝（防止超大 JSON 整读 + 解析撑爆堆）
  const shardStat = statSync(shardPath);
  if (!shardStat.isFile()) throw new Error(`分片不是普通文件：${shard.file}`);
  if (shardStat.size > limits.maxShardBytes) {
    throw new Error(
      `分片 ${shard.file} 过大（${formatMb(shardStat.size)} > ${formatMb(limits.maxShardBytes)} 上限）`
    );
  }
  let buffer: Buffer;
  try {
    buffer = readFileSync(shardPath);
  } catch (error) {
    throw new Error(`分片 ${shard.file} 读取失败：${errorMessage(error)}`);
  }
  // TOCTOU 复核：stat 之后文件被替换/增长时，按实际读到的字节数再判一次
  if (buffer.byteLength > limits.maxShardBytes) {
    throw new Error(
      `分片 ${shard.file} 过大（超过 ${formatMb(limits.maxShardBytes)} 上限）`
    );
  }
  const digest = createHash('sha256').update(buffer).digest('hex');
  if (digest.toLowerCase() !== shard.sha256.toLowerCase()) {
    throw new Error(`分片 ${shard.file} 校验失败（sha256 不匹配）`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(buffer.toString('utf8')));
  } catch {
    throw new Error(`分片 ${shard.file} 不是合法 JSON`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`分片 ${shard.file} 的内容必须是题目数组`);
  }
  if (parsed.length !== shard.count) {
    throw new Error(
      `分片 ${shard.file} 题量不符：清单声明 ${shard.count}，实际 ${parsed.length}`
    );
  }
  return parsed.map((item, itemIndex) => {
    try {
      return jsonValueToDto(item, itemIndex);
    } catch (error) {
      throw new Error(
        `分片 ${shard.file} 第 ${itemIndex + 1} 条题目校验失败：${errorMessage(error)}`
      );
    }
  });
}

/**
 * 惰性分片数组：访问第 i 项时才读取/校验该分片，避免一次性把 895MB 内容包
 * 的 60 个分片全部展开成 JS 对象（实测会触发 2GB 堆上限直接 OOM）。
 * 仍然保留 Array 接口（length、索引、flat/reduce 用 has trap），测试无需改动。
 */
function createLazyShards(
  root: string,
  manifest: ContentPackManifest,
  limits: ContentPackLimits = DEFAULT_CONTENT_PACK_LIMITS
): QuestionImportDto[][] {
  const target = new Array<QuestionImportDto[]>(manifest.shards.length);
  const isIndex = (prop: string | symbol): prop is string =>
    typeof prop === 'string' && /^(0|[1-9]\d*)$/.test(prop);
  return new Proxy(target, {
    get(t, prop, receiver) {
      if (isIndex(prop)) {
        const index = Number(prop);
        if (index >= 0 && index < t.length) {
          const shard = manifest.shards[index];
          return shard === undefined ? undefined : loadShardDtos(root, shard, limits);
        }
      }
      return Reflect.get(t, prop, receiver);
    },
    has(t, prop) {
      if (isIndex(prop) && Number(prop) < t.length) return true;
      return Reflect.has(t, prop);
    }
  });
}

/**
 * 校验内容包目录（只读，绝不写库）。
 * 任何一项失败都会抛出带中文原因的错误，调用方据此整包拒绝。
 */
export function verifyContentPackDirectory(
  dir: string,
  onProgress?: (progress: ContentProgress) => void,
  limits: ContentPackLimits = DEFAULT_CONTENT_PACK_LIMITS
): VerifiedPack {
  const root = path.resolve(dir);
  onProgress?.({ stage: 'verify', percent: 0, message: '正在读取内容包清单…' });

  const manifest = readManifestFile(root, limits);
  const totalShards = manifest.shards.length;
  const shards = createLazyShards(root, manifest, limits);
  let verifiedQuestions = 0;

  for (let index = 0; index < totalShards; index += 1) {
    const shard = manifest.shards[index];
    if (shard === undefined) continue;
    const shardNo = index + 1;

    onProgress?.({
      stage: 'verify',
      percent: Math.round((index / totalShards) * 100),
      message: `校验分片 ${shardNo}/${totalShards}…`,
      current: shardNo,
      total: totalShards
    });

    const dtos = loadShardDtos(root, shard, limits);
    verifiedQuestions += dtos.length;

    onProgress?.({
      stage: 'verify',
      percent: Math.round((shardNo / totalShards) * 100),
      message: `校验分片 ${shardNo}/${totalShards} 通过`,
      current: shardNo,
      total: totalShards
    });
  }

  if (verifiedQuestions !== manifest.questionCount) {
    throw new Error(
      `内容包题量不符：manifest 声明 ${manifest.questionCount}，分片合计 ${verifiedQuestions}`
    );
  }

  onProgress?.({
    stage: 'verify',
    percent: 100,
    message: `内容包校验通过：共 ${manifest.questionCount} 题`,
    current: manifest.questionCount,
    total: manifest.questionCount
  });

  return { manifest, shards, root };
}

/**
 * 异步版内容包校验：每校验一个分片让出一次事件循环。
 * 后台导入时主进程不能长时间同步跑完 60 个分片，否则界面按钮虽然可见但点不动。
 */
export async function verifyContentPackDirectoryAsync(
  dir: string,
  onProgress?: (progress: ContentProgress) => void,
  limits: ContentPackLimits = DEFAULT_CONTENT_PACK_LIMITS
): Promise<VerifiedPack> {
  const root = path.resolve(dir);
  onProgress?.({ stage: 'verify', percent: 0, message: '正在读取内容包清单…' });

  const manifest = readManifestFile(root, limits);
  const totalShards = manifest.shards.length;
  const shards = createLazyShards(root, manifest, limits);
  let verifiedQuestions = 0;

  for (let index = 0; index < totalShards; index += 1) {
    await yieldToEventLoop();
    // P2-55：校验阶段也响应取消（旧实现只在分片导入循环检查）
    if (cancelRequested) throw new ContentPackCancelledError(manifest);
    const shard = manifest.shards[index];
    if (shard === undefined) continue;
    const shardNo = index + 1;
    onProgress?.({
      stage: 'verify',
      percent: Math.round((index / totalShards) * 100),
      message: `校验分片 ${shardNo}/${totalShards}…`,
      current: shardNo,
      total: totalShards
    });
    const dtos = loadShardDtos(root, shard, limits);
    verifiedQuestions += dtos.length;
    onProgress?.({
      stage: 'verify',
      percent: Math.round((shardNo / totalShards) * 100),
      message: `校验分片 ${shardNo}/${totalShards} 通过`,
      current: shardNo,
      total: totalShards
    });
  }

  if (verifiedQuestions !== manifest.questionCount) {
    throw new Error(
      `内容包题量不符：manifest 声明 ${manifest.questionCount}，分片合计 ${verifiedQuestions}`
    );
  }
  onProgress?.({
    stage: 'verify',
    percent: 100,
    message: `内容包校验通过：共 ${manifest.questionCount} 题`,
    current: manifest.questionCount,
    total: manifest.questionCount
  });
  return { manifest, shards, root };
}

/* ============================== 已导入状态 ============================== */

function parsePackState(value: string): ContentPackState | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    const packId = record['packId'];
    const version = record['version'];
    const importedAt = record['importedAt'];
    const questionCount = record['questionCount'];
    if (
      typeof packId !== 'string' ||
      typeof version !== 'string' ||
      typeof importedAt !== 'number' ||
      typeof questionCount !== 'number'
    ) {
      return null;
    }
    return { packId, version, importedAt, questionCount };
  } catch {
    return null;
  }
}

function readPackState(ctx: DbContext, packId: string): ContentPackState | null {
  const rows = ctx.raw
    .prepare('SELECT value FROM app_kv WHERE key = ?')
    .all(`${KV_KEY_CONTENT_PACK_PREFIX}${packId}`) as Array<{ value: string }>;
  const row = rows[0];
  return row === undefined ? null : parsePackState(row.value);
}

function writePackState(ctx: DbContext, manifest: ContentPackManifest): void {
  const state: ContentPackState = {
    packId: manifest.packId,
    version: manifest.version,
    importedAt: Date.now(),
    questionCount: manifest.questionCount
  };
  const key = `${KV_KEY_CONTENT_PACK_PREFIX}${manifest.packId}`;
  const value = JSON.stringify(state);
  ctx.orm
    .insert(appKv)
    .values({ key, value, updatedAt: state.importedAt })
    .onConflictDoUpdate({
      target: appKv.key,
      set: { value, updatedAt: state.importedAt }
    })
    .run();
}

/** 读取任一内容包最近一次成功导入的状态（数据库损坏时调用方不要调用） */
export function getLastPackState(ctx: DbContext): ContentPackState | null {
  const rows = ctx.raw
    .prepare('SELECT value FROM app_kv WHERE key LIKE ?')
    .all(`${KV_KEY_CONTENT_PACK_PREFIX}%`) as Array<{ value: string }>;
  let latest: ContentPackState | null = null;
  for (const row of rows) {
    const state = parsePackState(row.value);
    if (state === null) continue;
    if (latest === null || state.importedAt > latest.importedAt) latest = state;
  }
  return latest;
}

/* ============================== 导入 ============================== */

function shouldCancel(options: ContentImportOptions): boolean {
  if (cancelRequested) return true;
  return options.shouldCancel?.() === true;
}

/** 校验阶段被取消的内部信号（携带已读取的 manifest，供调用方返回 cancelled 结果）。 */
class ContentPackCancelledError extends Error {
  readonly manifest: ContentPackManifest;
  constructor(manifest: ContentPackManifest) {
    super('内容包校验已取消');
    this.manifest = manifest;
  }
}

function cancelledResult(
  manifest: ContentPackManifest,
  imported: number,
  skipped: number,
  processed: number,
  options: ContentImportOptions
): ContentImportResult {
  const total = manifest.questionCount;
  const percent = total > 0 ? Math.round((processed / total) * 100) : 100;
  options.onProgress?.({
    // P2-55：取消不再是 stage:'done'（「完成」），而是独立阶段 'cancelled'
    stage: 'cancelled',
    percent,
    message: `已取消：已处理 ${processed}/${total} 题`,
    current: processed,
    total
  });
  return {
    packId: manifest.packId,
    version: manifest.version,
    imported,
    skipped,
    total,
    cancelled: true
  };
}

/** 让出事件循环，使 content:cancel 与进度事件能在分片之间得到处理。 */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** 内容资产库：本地/仓库导入包的 PDF 持久化到 userData，避免临时目录清理后打不开。 */
function contentAssetsRoot(): string {
  return path.join(app.getPath('userData'), 'content-assets');
}

/** packRoot 是否就是某个内置包目录（内置包 PDF 常驻安装目录，无需重复复制）。 */
function isBundledPackRoot(packRoot: string): boolean {
  const resolved = path.resolve(packRoot);
  return listBundledPackDirs().some((dir) => path.resolve(dir) === resolved);
}

/**
 * 把内容包内原卷 PDF 落到持久化资产目录，返回 paperId -> 可跨重启解析的相对路径。
 * - 内置包：PDF 已随安装包常驻，直接返回包内相对路径；
 * - 本地选择/仓库下载：包目录可能被移动或删除，复制到 userData/content-assets/<packId>/ 下。
 * 无 PDF 的试卷不会出现在返回值中，导入时据此保留数据库里已有的可用路径。
 */
function persistPackPdfs(packRoot: string, manifest: ContentPackManifest): Map<string, string> {
  const result = new Map<string, string>();
  const papers = manifest.papers ?? [];
  if (papers.length === 0) return result;
  if (isBundledPackRoot(packRoot)) {
    for (const paper of papers) {
      if (typeof paper.pdfFile !== 'string' || paper.pdfFile === '') continue;
      const candidate = path.resolve(packRoot, paper.pdfFile);
      const relative = path.relative(path.resolve(packRoot), candidate);
      // 老内容包可能保留已删除 PDF 的路径：必须确认文件真实存在，
      // 否则数据库会存进悬空 pdf_file，界面显示一个必然失败的「原卷 PDF」。
      if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
      // 纵深加固：源 PDF 必须是包目录内真实常规文件（拒绝经符号链接/目录链接指向包外）
      if (resolveRealFileWithin(path.resolve(packRoot), candidate) === null) continue;
      result.set(paper.id, paper.pdfFile.replace(/\\/g, '/'));
    }
    return result;
  }
  const assetsRoot = path.resolve(contentAssetsRoot());
  const assetRoot = path.resolve(assetsRoot, manifest.packId);
  // S-3 纵深防御：即使 manifest 校验被绕过，也确保资产根 / 每个目标文件都落在 content-assets 之内。
  const rootRel = path.relative(assetsRoot, assetRoot);
  if (rootRel === '' || rootRel.startsWith('..') || path.isAbsolute(rootRel)) {
    throw new Error(`内容包 packId 越界：${manifest.packId}`);
  }
  mkdirSync(assetsRoot, { recursive: true });
  let realAssetsRoot: string;
  try {
    realAssetsRoot = realpathSync(assetsRoot);
  } catch {
    realAssetsRoot = assetsRoot;
  }
  for (const paper of papers) {
    const rel = paper.pdfFile?.replace(/\\/g, '/');
    if (rel === undefined || rel === '') continue;
    const source = path.resolve(packRoot, rel);
    const relative = path.relative(path.resolve(packRoot), source);
    // 只允许包内路径；manifest 校验已经拒绝绝对路径与 ..，这里再兜底一次
    if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
    // 纵深加固：源 PDF 必须是包内真实常规文件，并从真实路径复制（避免二次跟随符号链接）
    const realSource = resolveRealFileWithin(path.resolve(packRoot), source);
    if (realSource === null) continue;
    const dest = path.resolve(assetRoot, relative);
    const destRel = path.relative(assetsRoot, dest);
    if (destRel === '' || destRel.startsWith('..') || path.isAbsolute(destRel)) continue;
    try {
      mkdirSync(path.dirname(dest), { recursive: true });
      // 目录建好后用真实路径再验一次：防止 content-assets/<packId> 或子目录是指向外部的符号链接。
      const realDir = realpathSync(path.dirname(dest));
      const dirRel = path.relative(realAssetsRoot, realDir);
      if (dirRel.startsWith('..') || path.isAbsolute(dirRel)) continue;
      // 目标文件若预先被放成符号链接，copyFileSync 会跟随链接覆盖外部文件 → 先删掉链接再写。
      try {
        if (lstatSync(dest).isSymbolicLink()) rmSync(dest, { force: true });
      } catch {
        // 目标不存在：正常
      }
      if (!existsSync(dest) || statSync(dest).size !== statSync(realSource).size) {
        copyFileSync(realSource, dest);
      }
      // 入库路径按「相对 content-assets 的实际位置」生成，而不是再用原始 packId 拼接。
      result.set(paper.id, path.posix.join('content-assets', destRel.replace(/\\/g, '/')));
    } catch (error) {
      console.warn(`[content] PDF 持久化失败（${paper.id}）：`, error);
    }
  }
  return result;
}

/**
 * 建立内容包里的「试卷—题目」关联。
 *
 * 分片中的每道题只存一份（按题干指纹去重），但同一道题可能被多套试卷复用；
 * 这里用 externalId -> fingerprint -> question.id 的映射，把每套卷的 questionIds 全部挂到
 * paper_questions，保证每套卷的题量不因跨卷去重而变少。
 */
function importPackPapers(
  ctx: DbContext,
  manifest: ContentPackManifest,
  externalToFingerprint: ReadonlyMap<string, string>,
  packRoot: string
): { resolvedPaperIds: Map<string, string>; failures: string[] } {
  const manifestPapers = manifest.papers ?? [];
  const resolvedPaperIds = new Map<string, string>();
  const paperFailures: string[] = [];
  if (manifestPapers.length === 0) return { resolvedPaperIds, failures: paperFailures };
  const pdfByPaper = persistPackPdfs(packRoot, manifest);

  const fingerprints = [...new Set(externalToFingerprint.values())];
  const fingerprintToId = new Map<string, string>();
  const externalIdToId = new Map<string, string>();
  const imageById = new Map<string, boolean>();
  const chunkSize = 500;
  for (let offset = 0; offset < fingerprints.length; offset += chunkSize) {
    const chunk = fingerprints.slice(offset, offset + chunkSize);
    const rows = ctx.orm
      .select({ id: questions.id, fingerprint: questions.fingerprint, hasImages: questions.hasImages })
      .from(questions)
      .where(inArray(questions.fingerprint, chunk))
      .all();
    for (const row of rows) {
      fingerprintToId.set(row.fingerprint, row.id);
      imageById.set(row.id, row.hasImages);
    }
  }
  // 用户可能编辑过内容包题目的题干，fingerprint 已变化；externalId 唯一且稳定，
  // 作为兜底匹配，避免重导入因卷面题位不足整包失败。
  const allExternalIds = manifestPapers.flatMap((paper) => paper.questionIds);
  for (let offset = 0; offset < allExternalIds.length; offset += chunkSize) {
    const chunk = allExternalIds.slice(offset, offset + chunkSize);
    const rows = ctx.orm
      .select({ id: questions.id, externalId: questions.externalId, hasImages: questions.hasImages })
      .from(questions)
      .where(inArray(questions.externalId, chunk))
      .all();
    for (const row of rows) {
      if (row.externalId === null) continue;
      externalIdToId.set(row.externalId, row.id);
      imageById.set(row.id, row.hasImages);
    }
  }

  const now = Date.now();
  const paperIdBySource = ctx.raw.prepare('SELECT id FROM papers WHERE source = ?');
  ctx.orm.transaction(() => {
    manifestPapers.forEach((paper, paperIndex) => {
      // F-11：每套卷独立 savepoint —— 某套卷关联失败只回滚这一套并记入 failures，
      // 不再让单套坏卷把整包（如申论 1,652 套）全部回滚、而分片题目却已提交的半截状态。
      const savepoint = `content_pack_paper_${paperIndex}`;
      ctx.raw.exec(`SAVEPOINT ${savepoint}`);
      try {
        const pdfFile = pdfByPaper.get(paper.id) ?? paper.pdfFile ?? null;
      // source 有唯一索引：若同 source 已由**另一个 id**入库（旧版包 id 方案 /
      // 源题库先导入 / 用户数据恢复），直接插 manifest id 会撞唯一约束、整包导入失败。
      // 同一 source 就是同一套卷，复用已有行，绝不新建重复行；manifest id 仅作别名。
      const sourceOwner = paperIdBySource.get(paper.source) as { id: string } | undefined;
      const paperDbId =
        sourceOwner !== undefined && sourceOwner.id !== paper.id ? sourceOwner.id : paper.id;
      if (paperDbId !== paper.id) {
        console.warn(`[content] 试卷 ${paper.id} 复用同 source 的已有行 ${paperDbId}`);
      }
      ctx.orm
        .insert(papers)
        .values({
          id: paperDbId,
          source: paper.source,
          year: paper.year,
          region: paper.region,
          examType: paper.examType,
          variant: paper.variant,
          difficulty: paper.difficulty,
          questionCount: paper.questionCount,
          imageQuestionCount: 0,
          chapters: paper.chapters,
          pdfFile,
          sourceUrl: null,
          createdAt: now,
          updatedAt: now
        })
        .onConflictDoUpdate({
          target: papers.id,
          set: {
            // 不覆盖 source：地区题库/旧版内容包可能用「2026 国考 行政执法」，
            // 新版包用「…行政执法卷」。覆盖会让同一套卷在试卷列表出现两行，
            // 旧练习记录也会与新试卷行脱钩。保留首次入库时的稳定 source。
            year: paper.year,
            region: paper.region,
            examType: paper.examType,
            variant: paper.variant,
            difficulty: paper.difficulty,
            questionCount: paper.questionCount,
            chapters: paper.chapters,
            // 新包没有 PDF 时不能用 null 覆盖旧包已有的可用路径
            ...(pdfFile !== null ? { pdfFile } : {}),
            updatedAt: now
          }
        })
        .run();

      ctx.orm.delete(paperQuestions).where(eq(paperQuestions.paperId, paperDbId)).run();

      // 按章节题量还原 sectionIndex / 卷面题号；chapterCounts 必须与 questionIds 数量一致。
      const sectionByQuestion: Array<{ sectionIndex: number; questionNumber: number }> = [];
      let questionNumber = 1;
      for (let sectionIndex = 0; sectionIndex < paper.chapters.length; sectionIndex += 1) {
        const chapter = paper.chapters[sectionIndex];
        for (let i = 0; i < (chapter?.questionCount ?? 0); i += 1) {
          sectionByQuestion.push({ sectionIndex, questionNumber });
          questionNumber += 1;
        }
      }

      let linked = 0;
      let imageQuestions = 0;
      for (let index = 0; index < paper.questionIds.length; index += 1) {
        const externalId = paper.questionIds[index];
        if (externalId === undefined) continue;
        const fingerprint = externalToFingerprint.get(externalId);
        if (fingerprint === undefined) continue;
        // 指纹优先；题干被用户编辑过时按 externalId 兜底（两者都指向同一道题）
        const questionId =
          fingerprintToId.get(fingerprint) ?? externalIdToId.get(externalId);
        if (questionId === undefined) continue;
        const position = sectionByQuestion[index] ?? { sectionIndex: 0, questionNumber: index + 1 };
        ctx.orm
          .insert(paperQuestions)
          .values({
            paperId: paperDbId,
            questionId,
            sectionIndex: position.sectionIndex,
            questionNumber: position.questionNumber
          })
          .onConflictDoNothing()
          .run();
        linked += 1;
        if (imageById.get(questionId) === true) imageQuestions += 1;
      }

      ctx.orm
        .update(papers)
        .set({ imageQuestionCount: imageQuestions, updatedAt: now })
        .where(eq(papers.id, paperDbId))
        .run();
      if (linked === 0) {
        throw new Error(`试卷「${paper.source}」没有关联到任何题目`);
      }
      if (linked !== paper.questionCount) {
        throw new Error(
          `试卷「${paper.source}」关联题量 ${linked} != 卷面题量 ${paper.questionCount}`
        );
      }
        resolvedPaperIds.set(paper.id, paperDbId);
        ctx.raw.exec(`RELEASE ${savepoint}`);
      } catch (error) {
        try {
          ctx.raw.exec(`ROLLBACK TO ${savepoint}`);
          ctx.raw.exec(`RELEASE ${savepoint}`);
        } catch (rollbackError) {
          console.warn('[content] 试卷 savepoint 回滚失败：', rollbackError);
        }
        paperFailures.push(
          `试卷「${paper.source}」导入失败：${error instanceof Error ? error.message : String(error)}`
        );
      }
    });
  });
  return { resolvedPaperIds, failures: paperFailures };
}

/**
 * 内容包导入后的溯源回填：
 * - 旧库里的题目可能还没有 external_id（粉笔题目 id），按内容包 DTO 的指纹回填；
 * - 题目地区按所属试卷回填（同一题可跨卷，取第一条有地区的归属）。
 *
 * 这些字段只用于回源校验/修复与专题地区筛选，不改变题干、答案或解析。
 */
function backfillProvenance(
  ctx: DbContext,
  rows: ReadonlyArray<{ fingerprint: string; externalId: string }>
): void {
  ctx.orm.transaction(() => {
    const update = ctx.raw.prepare(
      'UPDATE questions SET external_id = ? WHERE fingerprint = ? AND (external_id IS NULL OR external_id = \'\')'
    );
    for (const row of rows) update.run(row.externalId, row.fingerprint);
    ctx.raw.exec(`
      UPDATE questions
      SET region = COALESCE((
        SELECT p.region FROM paper_questions pq
        JOIN papers p ON p.id = pq.paper_id
        WHERE pq.question_id = questions.id AND p.region != ''
        LIMIT 1
      ), '')
      WHERE region = '' OR region IS NULL
    `);
  });
}

/** 内容包 DTO 语义校验：题干/答案/解析不能为空，选择题答案必须在选项范围内 */
function validatePackDto(dto: QuestionImportDto): string | null {
  if (typeof dto.stem !== 'string' || dto.stem.trim() === '') return '题干为空';
  if (String(dto.explanation ?? '').trim() === '') return '解析为空';
  const answer = dto.correctAnswer;
  const empty =
    answer === null ||
    answer === undefined ||
    (typeof answer === 'string' && answer.trim() === '') ||
    (Array.isArray(answer) && answer.length === 0);
  if (empty) return '答案为空';
  const isChoice = dto.type === 'single_choice' || dto.type === 'multiple_choice';
  if (isChoice) {
    const optionCount = dto.options !== undefined ? Object.keys(dto.options).length : 0;
    if (optionCount < 2) return '选择题至少需要 2 个选项';
    const answers = Array.isArray(answer) ? answer : [answer];
    if (answers.length === 0) return '选择题答案为空';
    if (dto.type === 'single_choice' && answers.length !== 1) return '单选题只能有一个正确答案';
  }
  if (
    dto.type === 'true_false' &&
    (typeof answer !== 'string' || !['true', 'false', '正确', '错误', '对', '错'].includes(answer))
  ) {
    return '判断题答案必须是 true/false（或正确/错误）';
  }
  if (dto.options !== undefined) {
    const letters = new Set(Object.keys(dto.options));
    const answers = Array.isArray(answer) ? answer : [answer];
    for (const item of answers) {
      if (!letters.has(String(item).toUpperCase())) {
        return `答案 ${String(item)} 不在选项范围内`;
      }
    }
  }
  return null;
}

/**
 * 导入已校验的内容包。策略固定 skip（不覆盖用户数据）。
 * 每个分片单独走 executeImportAsync（批次记录可按分片追溯），分片之间检查取消。
 *
 * better-sqlite3 的导入是同步的，若不在分片间 await 让出事件循环，
 * 主进程会一直跑到全部导入结束，取消 IPC 与进度渲染都只能排在最后。
 */
async function importVerifiedPack(
  ctx: DbContext,
  verified: VerifiedPack,
  options: ContentImportOptions,
  /** 隔离重建（损坏库恢复）路径：试卷级失败必须整体抛错触发回滚，不能产出缺卷的新库 */
  strictPaperFailures = false
): Promise<ContentImportResult> {
  const { manifest, shards, root } = verified;
  const total = manifest.questionCount;
  const startedAt = Date.now();
  let imported = 0;
  let skipped = 0;
  let processed = 0;

  // 种子包：题库已有任何题目时不写入（避免把示例题灌进用户真实题库），
  // 但仍记录 pack state，避免每次启动重复校验/提示。
  if (manifest.seedOnly === true) {
    const row = ctx.raw.prepare('SELECT COUNT(*) AS c FROM questions').get() as
      | { c: number }
      | undefined;
    const existing = row?.c ?? 0;
    if (existing > 0) {
      writePackState(ctx, manifest);
      options.onProgress?.({
        stage: 'done',
        percent: 100,
        message: `题库已有 ${existing} 题，跳过种子包（共 ${total} 题）`,
        current: 0,
        total
      });
      return {
        packId: manifest.packId,
        version: manifest.version,
        imported: 0,
        skipped: total,
        total,
        cancelled: false
      };
    }
  }

  const failures: string[] = [];
  // 导入时顺手收集轻量映射，避免最后为了建立试卷关联再把 60 个分片全部展开。
  const externalToFingerprint = new Map<string, string>();
  for (let index = 0; index < shards.length; index += 1) {
    // 先让出事件循环，再做取消检查：这样用户在上一批进度出现后点击「取消」，
    // 下一次检查能真正看到 cancelRequested。
    await yieldToEventLoop();
    if (shouldCancel(options)) {
      return { ...cancelledResult(manifest, imported, skipped, processed, options), failures };
    }

    const shard = manifest.shards[index];
    const dtos = shards[index] ?? [];
    const shardFile = shard?.file ?? `shard-${index + 1}`;

    // 语义校验不合格的题不静默入库：记录中文原因，其他题继续导入。
    const valid: QuestionImportDto[] = [];
    const originalIndex: number[] = [];
    dtos.forEach((dto, dtoIndex) => {
      const reason = validatePackDto(dto);
      if (reason !== null) {
        failures.push(`${shardFile} 第 ${dtoIndex + 1} 题：${reason}`);
        return;
      }
      valid.push(dto);
      originalIndex.push(dtoIndex);
    });

    for (const dto of valid) {
      if (dto.externalId === undefined || dto.externalId === '') continue;
      externalToFingerprint.set(dto.externalId, computeDtoFingerprint(dto));
    }

    // F-12：内容包导入改用异步版（每 200 题批间让出事件循环），大包导入不再卡住界面。
    const summary = await executeImportAsync(ctx, valid, 'skip', null, true, {
      sourceFile: `content-pack:${manifest.packId}/${shardFile}`,
      format: 'json'
    });
    imported += summary.imported;
    skipped += summary.skipped;
    processed += dtos.length;

    // 写库失败先原样重试一次（常见于临时锁/约束碰撞）；仍失败才进入错误清单。
    if (summary.failed.length > 0) {
      const retryDtos = summary.failed
        .map((failure) => valid[failure.index])
        .filter((dto): dto is QuestionImportDto => dto !== undefined);
      const retry = await executeImportAsync(ctx, retryDtos, 'skip', null, true, {
        sourceFile: `content-pack:${manifest.packId}/${shardFile}#retry`,
        format: 'json'
      });
      imported += retry.imported;
      skipped += retry.skipped;
      const stillFailed = new Set(retry.failed.map((failure) => failure.index));
      summary.failed.forEach((failure, retryIndex) => {
        if (!stillFailed.has(retryIndex)) return;
        const dtoIndex = originalIndex[failure.index] ?? failure.index;
        failures.push(`${shardFile} 第 ${dtoIndex + 1} 题：${failure.reason}`);
      });
    }

    const elapsedMs = Math.max(0, Date.now() - startedAt);
    options.onProgress?.({
      stage: 'import',
      percent: total > 0 ? Math.round((processed / total) * 100) : 100,
      message: `导入 ${processed}/${total} 题…`,
      current: processed,
      total,
      elapsedMs,
      ...(elapsedMs >= 200 && processed > 0
        ? { questionsPerSecond: Math.round((processed / (elapsedMs / 1000)) * 10) / 10 }
        : {})
    });
  }

  options.onProgress?.({
    stage: 'import',
    percent: 100,
    message: '正在建立试卷结构与题目关联…',
    current: total,
    total
  });
  const paperImport = importPackPapers(ctx, manifest, externalToFingerprint, root);
  // F-11：单套卷失败记入 failures 并继续；隔离重建路径要求严格（抛错触发 rollbackQuarantine）。
  failures.push(...paperImport.failures);
  if (strictPaperFailures && paperImport.failures.length > 0) {
    throw new Error(
      `内容包试卷导入失败 ${paperImport.failures.length} 套：${paperImport.failures[0] ?? ''}`
    );
  }
  backfillProvenance(
    ctx,
    [...externalToFingerprint].map(([externalId, fingerprint]) => ({ externalId, fingerprint }))
  );
  // 内容包导入本身已回填 external_id/region，标记一次，避免下次 content:status
  // 再同步解析整包做溯源（大包会卡住主线程）。
  ctx.raw
    .prepare('INSERT OR REPLACE INTO app_kv (key, value, updated_at) VALUES (?, ?, ?)')
    .run(
      'source.provenance.v1',
      JSON.stringify({ at: Date.now(), packId: manifest.packId }),
      Date.now()
    );

  // 只有全部题目成功入库才记「该版本已完成」。否则下次启动会因版本相同直接跳过，
  // 失败题永远没有机会通过「重试导入」补回。
  if (failures.length === 0) writePackState(ctx, manifest);

  const doneElapsedMs = Math.max(0, Date.now() - startedAt);
  options.onProgress?.({
    stage: 'done',
    percent: 100,
    message:
      failures.length === 0
        ? `内容包导入完成：共 ${total} 题`
        : `内容包导入完成：共 ${total} 题，${failures.length} 道失败（见错误清单）`,
    current: total,
    total,
    elapsedMs: doneElapsedMs,
    ...(doneElapsedMs >= 200 && total > 0
      ? { questionsPerSecond: Math.round((total / (doneElapsedMs / 1000)) * 10) / 10 }
      : {})
  });

  return {
    packId: manifest.packId,
    version: manifest.version,
    imported,
    skipped,
    total,
    cancelled: false,
    failures
  };
}

/**
 * 启动后的一次性溯源回填（老库升级到 v7 时用）：
 * 已安装用户的内容包版本往往与内置包一致，ensureBundledContentPacks 会直接跳过，
 * 因此需要单独从已导入的内置包分片回填 external_id / region。
 *
 * 多包：行测包与申论包分别记录完成标记。旧实现只读「最大包」，申论题的
 * external_id 永远不会被回填，回源修复/地区筛选对申论全部失效。
 */
const PROVENANCE_KEY = 'source.provenance.v1';

export function ensureProvenanceBackfill(ctx: DbContext): { backfilled: boolean; questions: number } {
  const dirs = listBundledPackDirs();
  if (dirs.length === 0) return { backfilled: false, questions: 0 };
  const paperCount = ctx.raw.prepare('SELECT COUNT(*) AS c FROM papers').get() as { c: number };
  if (paperCount.c === 0) return { backfilled: false, questions: 0 };

  const rows: Array<{ fingerprint: string; externalId: string }> = [];
  const completed: ContentPackManifest[] = [];
  let questions = 0;
  let anyMissing = false;
  for (const dir of dirs) {
    let manifest: ContentPackManifest;
    try {
      manifest = readManifestFile(dir);
    } catch {
      continue;
    }
    const flagKey = `${PROVENANCE_KEY}:${manifest.packId}`;
    const flagged =
      ctx.raw.prepare('SELECT 1 AS ok FROM app_kv WHERE key = ?').get(flagKey) !== undefined;
    if (flagged) continue;
    anyMissing = true;
    try {
      for (const shard of manifest.shards) {
        for (const dto of loadShardDtos(dir, shard)) {
          const externalId = dto.externalId?.trim() ?? '';
          if (externalId === '') continue;
          rows.push({ fingerprint: computeDtoFingerprint(dto), externalId });
        }
      }
      completed.push(manifest);
      questions += manifest.questionCount;
    } catch (error) {
      // 溯源回填只是锦上添花；单个包分片损坏不能阻断启动，也不能标记为已完成。
      console.warn(`[content] provenance backfill skipped (${manifest.packId}): shard unreadable`, error);
    }
  }
  if (!anyMissing) return { backfilled: false, questions: 0 };
  // 没有任何一个包完整读取成功：不能写完成标记，否则下次启动永远不再重试回填。
  if (completed.length === 0) return { backfilled: false, questions: 0 };
  if (rows.length > 0) backfillProvenance(ctx, rows);
  const now = Date.now();
  const writeFlag = ctx.raw.prepare(
    'INSERT OR REPLACE INTO app_kv (key, value, updated_at) VALUES (?, ?, ?)'
  );
  for (const manifest of completed) {
    writeFlag.run(
      `${PROVENANCE_KEY}:${manifest.packId}`,
      JSON.stringify({ at: now, packId: manifest.packId }),
      now
    );
  }
  // 兼容旧版本读取的全局标记
  writeFlag.run(PROVENANCE_KEY, JSON.stringify({ at: now, packId: completed[0]?.packId ?? '' }), now);
  return { backfilled: rows.length > 0, questions };
}

/** 校验并导入一个内容包目录（重复导入走 skip，不覆盖已有题目） */
export async function importContentPackFromDirectory(
  ctx: DbContext,
  dir: string,
  options: ContentImportOptions
): Promise<ContentImportResult> {
  return withContentLock(() => importContentPackFromDirectoryUnlocked(ctx, dir, options));
}

async function importContentPackFromDirectoryUnlocked(
  ctx: DbContext,
  dir: string,
  options: ContentImportOptions
): Promise<ContentImportResult> {
  resetContentCancel();
  let verified: VerifiedPack;
  try {
    verified = await verifyContentPackDirectoryAsync(dir, options.onProgress);
  } catch (error) {
    if (error instanceof ContentPackCancelledError) {
      return cancelledResult(error.manifest, 0, 0, 0, options);
    }
    options.onProgress?.({
      stage: 'error',
      percent: 0,
      message: `内容包校验失败：${errorMessage(error)}`
    });
    throw error;
  }
  return await importVerifiedPack(ctx, verified, options);
}

/** 版本相同还不够：卷/题关联被外部破坏时也要重新走一次 skip 导入补齐。 */
function bundledPackStillComplete(ctx: DbContext, manifest: ContentPackManifest): boolean {
  const papers = manifest.papers;
  if (papers === undefined || papers.length === 0) return true;
  const count = ctx.raw.prepare(
    'SELECT COUNT(*) AS c FROM paper_questions WHERE paper_id = ?'
  );
  for (const paper of papers) {
    const row = count.get(paper.id) as { c: number } | undefined;
    if (row === undefined || row.c < paper.questionCount) return false;
  }
  return true;
}

/**
 * 启动时确保内置内容包已导入：
 * - app_kv 中同一 packId 的 version 与 manifest 相同 → 跳过；
 * - 版本不同 → 走 skip 策略补齐缺失题目（不覆盖用户修改）。
 */
let ensureBundledInFlight: Promise<ContentImportResult[]> | null = null;

/** content:status 用：是否有内置包正在后台导入。 */
export function isBundledImportRunning(): boolean {
  return ensureBundledInFlight !== null;
}
let ensureBundledListeners = new Set<(progress: ContentProgress) => void>();
let ensureBundledLastProgress: ContentProgress | null = null;

/** 所有并发调用者共享一次导入，但各自收到完整进度；晚加入者先补发最后一条进度。 */
function subscribeBundledProgress(
  onProgress?: (progress: ContentProgress) => void
): (progress: ContentProgress) => void {
  const listener = (progress: ContentProgress): void => {
    for (const sink of ensureBundledListeners) {
      try {
        sink(progress);
      } catch (error) {
        console.warn('[content] progress listener failed:', error);
      }
    }
  };
  if (onProgress !== undefined) {
    ensureBundledListeners.add(onProgress);
    if (ensureBundledLastProgress !== null) {
      try {
        onProgress(ensureBundledLastProgress);
      } catch (error) {
        console.warn('[content] late progress listener failed:', error);
      }
    }
  }
  return listener;
}

/**
 * 启动门禁的并发保护：React StrictMode 在开发态会执行两次 effect，
 * 两次 content:ensureBundled 必须共享同一次导入，不能并发写同一批数据。
 */
export function ensureBundledContentPacks(
  ctx: DbContext,
  onProgress?: (progress: ContentProgress) => void
): Promise<ContentImportResult[]> {
  if (ensureBundledInFlight !== null) {
    const run = ensureBundledInFlight;
    if (onProgress !== undefined) {
      ensureBundledListeners.add(onProgress);
      if (ensureBundledLastProgress !== null) {
        try {
          onProgress(ensureBundledLastProgress);
        } catch (error) {
          console.warn('[content] late progress listener failed:', error);
        }
      }
      void run
        .finally(() => ensureBundledListeners.delete(onProgress))
        .catch(() => undefined);
    }
    return run;
  }
  const listener = subscribeBundledProgress(onProgress);
  const run = withContentLock(() =>
    ensureBundledContentPacksUnlocked(ctx, (progress) => {
      ensureBundledLastProgress = progress;
      listener(progress);
    })
  ).finally(() => {
    ensureBundledInFlight = null;
    ensureBundledListeners = new Set();
    ensureBundledLastProgress = null;
  });
  ensureBundledInFlight = run;
  return run;
}

async function ensureBundledContentPacksUnlocked(
  ctx: DbContext,
  onProgress?: (progress: ContentProgress) => void
): Promise<ContentImportResult[]> {
  resetContentCancel();
  const results: ContentImportResult[] = [];

  for (const dir of listBundledPackDirs()) {
    let manifest: ContentPackManifest;
    try {
      manifest = readManifestFile(dir);
    } catch (error) {
      onProgress?.({
        stage: 'error',
        percent: 0,
        message: `内置内容包 ${path.basename(dir)} 无效：${errorMessage(error)}`
      });
      throw error;
    }

    const state = readPackState(ctx, manifest.packId);
    if (
      state !== null &&
      state.version === manifest.version &&
      state.questionCount === manifest.questionCount &&
      bundledPackStillComplete(ctx, manifest)
    ) {
      results.push({
        packId: manifest.packId,
        version: manifest.version,
        imported: 0,
        skipped: manifest.questionCount,
        total: manifest.questionCount,
        cancelled: false
      });
      continue;
    }

    const options: ContentImportOptions = { source: 'bundled', onProgress };
    try {
      const verified = await verifyContentPackDirectoryAsync(dir, onProgress);
      results.push(await importVerifiedPack(ctx, verified, options));
    } catch (error) {
      if (error instanceof ContentPackCancelledError) {
        results.push(cancelledResult(error.manifest, 0, 0, 0, options));
        break;
      }
      onProgress?.({
        stage: 'error',
        percent: 0,
        message: `内置内容包 ${path.basename(dir)} 校验失败：${errorMessage(error)}`
      });
      throw error;
    }

    if (cancelRequested) break;
  }

  return results;
}

/* ============================== 健康检测 + 恢复 ============================== */

interface QuarantinedFile {
  originalPath: string;
  quarantinedPath: string;
}

/**
 * 把数据库文件（含 -wal/-shm）改名隔离，绝不删除。
 *
 * preExisting 由调用方持有并在每次 rename **之前**登记：
 * 若第 2 个文件 rename 失败，调用方仍能知道第 1 个文件「隔离前已存在」，
 * 回滚时不会把未成功隔离的原文件当成本次新建文件删掉（P0：中途失败丢库）。
 */
function quarantineDatabaseFiles(
  dbPath: string,
  stamp: number,
  quarantined: QuarantinedFile[],
  preExisting: Set<string>
): void {
  for (const originalPath of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (!existsSync(originalPath)) continue;
    // 先登记再改名：rename 抛错时该文件仍留在原名，回滚必须保留它。
    preExisting.add(originalPath);
    const quarantinedPath = `${originalPath}.corrupt-${stamp}`;
    renameSync(originalPath, quarantinedPath);
    quarantined.push({ originalPath, quarantinedPath });
  }
}

/** 回滚：删除本次新建的库文件并把已隔离文件改回原名（旧库即使仍损坏也保持原状） */
function rollbackQuarantine(
  dbPath: string,
  quarantined: readonly QuarantinedFile[],
  preExisting: ReadonlySet<string>
): { restored: boolean; leftover: string[] } {
  try {
    closeDb();
  } catch {
    // 连接已关闭 / 从未打开
  }

  // 只删除「本次新建」的文件：
  // - 隔离前不存在 → 一定是新建；
  // - 隔离前存在且已成功改名 → 原名处是新建的；
  // - 隔离前存在但改名失败 → 原名处仍是用户原文件，绝不能删。
  const quarantinedOriginals = new Set(quarantined.map((item) => item.originalPath));
  for (const filePath of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (preExisting.has(filePath) && !quarantinedOriginals.has(filePath)) continue;
    try {
      rmSync(filePath, { force: true });
    } catch {
      // 清理失败不影响后续改名回滚
    }
  }

  let restored = true;
  const leftover: string[] = [];
  for (const item of quarantined) {
    try {
      renameSync(item.quarantinedPath, item.originalPath);
    } catch {
      restored = false;
      leftover.push(item.quarantinedPath);
    }
  }

  // 尽力恢复原连接（旧库损坏时仍会失败，保持恢复页即可）
  try {
    getDb();
  } catch {
    // ignore
  }
  return { restored, leftover };
}

/**
 * 从内容包目录恢复 / 补齐题库：
 * - 先校验内容包（校验失败时完全不碰数据库）；
 * - 数据库健康 → 幂等补齐；
 * - 数据库不健康 → 关闭连接、隔离旧库（改名不删除）、新建库并导入；
 *   导入或建库失败时回滚（删除新建库 + 恢复旧文件名）。
 */
export async function importOrRecoverFromPackDirectory(
  packDir: string,
  options: ContentImportOptions
): Promise<ContentImportResult> {
  return withContentLock(() => importOrRecoverFromPackDirectoryUnlocked(packDir, options));
}

/** 已持有内容锁时使用的实现（仓库导入需要把「下载 → 导入」放在同一个锁内）。 */
export async function importOrRecoverFromPackDirectoryUnlocked(
  packDir: string,
  options: ContentImportOptions
): Promise<ContentImportResult> {
  // 不在这里无条件重置：GitHub 下载阶段用户可能已点取消。
  // 若已请求取消，直接结束，避免「下载完成后又被重置并继续导入」。
  if (cancelRequested) {
    throw new Error('已取消');
  }
  resetContentCancel();

  let verified: VerifiedPack;
  try {
    verified = await verifyContentPackDirectoryAsync(packDir, options.onProgress);
  } catch (error) {
    if (error instanceof ContentPackCancelledError) {
      return cancelledResult(error.manifest, 0, 0, 0, options);
    }
    options.onProgress?.({
      stage: 'error',
      percent: 0,
      message: `内容包校验失败：${errorMessage(error)}`
    });
    throw error;
  }

  const health = probeDatabaseHealth();
  if (health.healthy) {
    let ctx: DbContext | null = null;
    try {
      ctx = getDb();
    } catch {
      // 完整性检查通过但初始化（建表 / 迁移）失败：按损坏处理，走隔离恢复
      closeDb();
      ctx = null;
    }
    if (ctx !== null) {
      return await importVerifiedPack(ctx, verified, options);
    }
  }

  const dbPath = resolveDatabasePath();
  closeDb();

  const stamp = Date.now();
  const quarantined: QuarantinedFile[] = [];
  const preExisting = new Set<string>();
  try {
    quarantineDatabaseFiles(dbPath, stamp, quarantined, preExisting);
    // getDb 会创建新库并执行幂等建表 / 迁移
    const ctx = getDb();

    const quarantinedName =
      quarantined.length > 0
        ? path.basename(quarantined[0]?.quarantinedPath ?? dbPath)
        : path.basename(dbPath);
    options.onProgress?.({
      stage: 'verify',
      percent: 0,
      message: `已隔离旧数据库（${quarantinedName}），正在重建题库…`
    });

    const rebuilt = await importVerifiedPack(ctx, verified, options, true);
    // S-6：隔离重建的新库没有 data_meta —— 强制进入「冲突待确认」状态，阻止自动导出
    // 用新建的缓存库覆盖桌面 user-data 真源；等用户显式选择 JSON 或当前库为准。
    writeUserDataConflict(ctx, {
      reason: 'content-rebuild',
      at: Date.now(),
      detail: '数据库损坏后用内容包隔离重建，个人数据待确认'
    });
    return rebuilt;
  } catch (error) {
    const message = errorMessage(error);
    const rolledBack = rollbackQuarantine(dbPath, quarantined, preExisting);
    if (!rolledBack.restored) {
      throw new Error(
        `恢复失败：${message}；旧数据库隔离文件未能还原，保留在 ${rolledBack.leftover.join('、')}`
      );
    }
    throw new Error(`恢复失败：${message}；已还原旧数据库文件`);
  }
}

/**
 * 从「全部内置内容包」恢复题库（恢复页 / 内容包损坏时使用）。
 *
 * 旧实现只恢复题量最大的那个包，行测恢复后申论仍然缺失；用户必须重启两次才能补齐。
 * 现在：先逐包完整校验（任何一包损坏都不碰数据库），再一次性导入全部包；
 * 数据库不健康时只隔离一次，任一包导入失败整体回滚。
 */
export async function importOrRecoverFromAllBundledPacks(
  options: ContentImportOptions
): Promise<ContentImportResult[]> {
  return withContentLock(async () => {
    const dirs = listBundledPackDirs();
    if (dirs.length === 0) throw new Error('安装包内未找到题库内容包');
    resetContentCancel();

    const verified: VerifiedPack[] = [];
    for (const dir of dirs) {
      try {
        verified.push(await verifyContentPackDirectoryAsync(dir, options.onProgress));
      } catch (error) {
        if (error instanceof ContentPackCancelledError) {
          return [cancelledResult(error.manifest, 0, 0, 0, options)];
        }
        throw error;
      }
    }

    let ctx: DbContext | null = null;
    if (probeDatabaseHealth().healthy) {
      try {
        ctx = getDb();
      } catch {
        closeDb();
        ctx = null;
      }
    }
    if (ctx !== null) {
      const results: ContentImportResult[] = [];
      for (const pack of verified) {
        if (shouldCancel(options)) {
          results.push(cancelledResult(pack.manifest, 0, 0, 0, options));
          break;
        }
        const result = await importVerifiedPack(ctx, pack, options);
        results.push(result);
        if (result.cancelled) break;
      }
      return results;
    }

    const dbPath = resolveDatabasePath();
    closeDb();
    const stamp = Date.now();
    const quarantined: QuarantinedFile[] = [];
    const preExisting = new Set<string>();
    try {
      quarantineDatabaseFiles(dbPath, stamp, quarantined, preExisting);
      const newCtx = getDb();
      const quarantinedName =
        quarantined.length > 0
          ? path.basename(quarantined[0]?.quarantinedPath ?? dbPath)
          : path.basename(dbPath);
      options.onProgress?.({
        stage: 'verify',
        percent: 0,
        message: `已隔离旧数据库（${quarantinedName}），正在重建题库（${verified.length} 个内容包）…`
      });
      const results: ContentImportResult[] = [];
      for (const pack of verified) {
        if (shouldCancel(options)) {
          results.push(cancelledResult(pack.manifest, 0, 0, 0, options));
          break;
        }
        const result = await importVerifiedPack(newCtx, pack, options, true);
        results.push(result);
        if (result.cancelled) break;
      }
      // S-6：隔离重建后进入「冲突待确认」状态（同 importOrRecoverFromPackDirectoryUnlocked）
      writeUserDataConflict(newCtx, {
        reason: 'content-rebuild',
        at: Date.now(),
        detail: '数据库损坏后用内置内容包隔离重建，个人数据待确认'
      });
      return results;
    } catch (error) {
      const message = errorMessage(error);
      const rolledBack = rollbackQuarantine(dbPath, quarantined, preExisting);
      if (!rolledBack.restored) {
        throw new Error(
          `恢复失败：${message}；旧数据库隔离文件未能还原，保留在 ${rolledBack.leftover.join('、')}`
        );
      }
      throw new Error(`恢复失败：${message}；已还原旧数据库文件`);
    }
  });
}
