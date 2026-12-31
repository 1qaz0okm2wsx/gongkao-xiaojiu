/**
 * services/contentRepoService.ts — GitHub 私有仓库内容包配置与下载。
 *
 * 职责边界：
 * - 配置独立存放于 userData/content-repo.json（不写 app_kv），数据库损坏时仍可读取；
 * - 访问令牌经 Electron safeStorage 加密后只写不读（视图仅暴露 hasToken）；
 * - 下载只读 GitHub Contents API（raw），运行时绝不上传任何本地数据；
 * - 下载后仅做 manifest / 分片 sha256 / count 基础校验，导入与数据库恢复交给 contentPackService。
 */
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import path from 'node:path';
import { app, safeStorage } from 'electron';
import { CONTENT_REPO_CONFIG_FILE } from '@shared/constants';
import type {
  ContentPackManifest,
  ContentPackShard,
  ContentProgress,
  ContentRepoConfigView,
  SaveContentRepoConfigReq
} from '@shared/types';
import { isContentCancelRequested, isValidContentPackId } from '@main/services/contentPackService';
import {
  DEFAULT_CONTENT_PACK_LIMITS,
  formatMb,
  type ContentPackLimits
} from '@main/services/contentPackLimits';

const GITHUB_API_BASE = 'https://api.github.com';
const GITHUB_API_VERSION = '2022-11-28';
const GITHUB_USER_AGENT = 'gongkao-xiaojiu';
const REQUEST_TIMEOUT_MS = 30_000;
const REQUEST_MAX_RETRIES = 1;
const CANCEL_POLL_MS = 200;
const DEFAULT_BRANCH = 'main';

/** 内容包校验失败（manifest / 分片 sha256 / count 任一不合法） */
const INVALID_PACK_MESSAGE = '仓库中的内容包损坏或格式不正确（分片校验失败）';
const TOKEN_INVALID_MESSAGE = 'GitHub 令牌无效或没有访问该私有仓库的权限';
const FORBIDDEN_MESSAGE = 'GitHub 拒绝访问（可能是令牌权限不足或触发限流），请检查 Contents: Read 权限';

/** Windows 记事本保存的 UTF-8 文件可能带 BOM；JSON.parse 会把 BOM 当成非法字符 */
function parseJsonText(text: string): unknown {
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
}
const NOT_FOUND_MESSAGE = '仓库/分支/目录不存在，或令牌无权访问（私有仓库请确认 Contents: Read）';
const NETWORK_MESSAGE = '无法连接 GitHub，请检查网络或代理后重试';

/** 下载结果：调用方负责在 finally 中执行 cleanup（递归删除临时目录） */
export interface DownloadedRepoPack {
  packDir: string;
  cleanup: () => void;
}

export interface DownloadRepoPackOptions {
  onProgress?: ((progress: ContentProgress) => void) | undefined;
  shouldCancel?: (() => boolean) | undefined;
  /** S-10：覆盖内容包下载的规模上限（测试注入更小上限用） */
  limits?: Partial<ContentPackLimits> | undefined;
}

interface ContentRepoConfigStore {
  repo: string;
  branch: string;
  path: string;
  tokenEnc: string;
}

/* ============================== 错误类型 ============================== */

/** 用户主动取消（handler 统一转成中文「已取消」） */
export class ContentCancelledError extends Error {
  constructor() {
    super('已取消');
    this.name = 'ContentCancelledError';
  }
}

/** 仓库配置 / 令牌不可用 */
export class ContentRepoConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContentRepoConfigError';
  }
}

/** GitHub 鉴权 / 权限 / 不存在等可读错误 */
export class ContentRepoAccessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContentRepoAccessError';
  }
}

/** 网络失败 / 超时 */
export class ContentNetworkError extends Error {
  constructor(message: string = NETWORK_MESSAGE) {
    super(message);
    this.name = 'ContentNetworkError';
  }
}

/** manifest 或分片校验失败（可带更具体的中文原因，如超过规模上限） */
export class ContentPackValidationError extends Error {
  constructor(message: string = INVALID_PACK_MESSAGE) {
    super(message);
    this.name = 'ContentPackValidationError';
  }
}

/** 非鉴权类 HTTP 错误（用于重试与最终映射） */
class HttpStatusError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`HTTP ${status}`);
    this.name = 'HttpStatusError';
    this.status = status;
  }
}

/* ============================== 配置文件读写 ============================== */

function configFilePath(): string {
  return path.join(app.getPath('userData'), CONTENT_REPO_CONFIG_FILE);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function emptyStore(): ContentRepoConfigStore {
  return { repo: '', branch: DEFAULT_BRANCH, path: '', tokenEnc: '' };
}

/**
 * 读取配置。文件不存在 / 内容损坏时返回空配置：
 * 配置损坏不应阻断启动门禁（content:status 依赖 isContentRepoConfigured）。
 */
function readStore(): ContentRepoConfigStore {
  const file = configFilePath();
  if (!existsSync(file)) return emptyStore();
  try {
    const raw: unknown = parseJsonText(readFileSync(file, 'utf-8'));
    if (!isRecord(raw)) return emptyStore();
    const repo = typeof raw['repo'] === 'string' ? raw['repo'].trim() : '';
    const branchRaw = typeof raw['branch'] === 'string' ? raw['branch'].trim() : '';
    const pathRaw = typeof raw['path'] === 'string' ? raw['path'].trim() : '';
    const tokenEnc = typeof raw['tokenEnc'] === 'string' ? raw['tokenEnc'].trim() : '';
    return {
      repo,
      branch: branchRaw.length > 0 ? branchRaw : DEFAULT_BRANCH,
      path: pathRaw,
      tokenEnc
    };
  } catch {
    return emptyStore();
  }
}

/** 原子写：先写 .tmp 再 rename；令牌只以 safeStorage 密文写入 */
function writeStore(store: ContentRepoConfigStore): void {
  const file = configFilePath();
  mkdirSync(path.dirname(file), { recursive: true });
  const tmpFile = `${file}.tmp`;
  try {
    writeFileSync(tmpFile, `${JSON.stringify(store, null, 2)}\n`, {
      encoding: 'utf-8',
      mode: 0o600
    });
    renameSync(tmpFile, file);
    try {
      chmodSync(file, 0o600);
    } catch {
      // Windows 上 chmod 语义有限；写入 userData 即可，失败不影响配置可用性
    }
  } catch (error) {
    try {
      rmSync(tmpFile, { force: true });
    } catch {
      // 清理失败不覆盖原始错误
    }
    throw error;
  }
}

function toView(store: ContentRepoConfigStore): ContentRepoConfigView {
  return {
    repo: store.repo,
    branch: store.branch,
    path: store.path,
    hasToken: store.tokenEnc.length > 0
  };
}

/**
 * repo 归一化为 owner/repo：
 * 接受 owner/repo 与 https://github.com/owner/repo(.git)，拒绝其他域名 / 空值 / 多级路径。
 */
export function normalizeGitHubRepo(input: string): string {
  const raw = input.trim();
  if (raw.length === 0) {
    throw new ContentRepoConfigError('仓库不能为空，请填写 owner/repo');
  }

  let repoPath = raw;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new ContentRepoConfigError(
        'GitHub 仓库地址无效，请填写 owner/repo 或 https://github.com/owner/repo'
      );
    }
    if (url.protocol !== 'https:') {
      throw new ContentRepoConfigError('仅支持 https://github.com/owner/repo 形式的仓库地址');
    }
    if (url.hostname !== 'github.com' && url.hostname !== 'www.github.com') {
      throw new ContentRepoConfigError('仅支持 github.com 上的私有仓库');
    }
    if (url.username.length > 0 || url.password.length > 0) {
      throw new ContentRepoConfigError('仓库地址不能包含用户名或密码');
    }
    try {
      repoPath = decodeURIComponent(url.pathname);
    } catch {
      throw new ContentRepoConfigError('仓库地址包含无法识别的字符');
    }
  }

  repoPath = repoPath.replace(/^\/+|\/+$/g, '');
  if (repoPath.toLowerCase().endsWith('.git')) {
    repoPath = repoPath.slice(0, -4);
  }
  const segments = repoPath.split('/');
  if (segments.length !== 2) {
    throw new ContentRepoConfigError('仓库格式应为 owner/repo');
  }
  const owner = segments[0] ?? '';
  const repo = segments[1] ?? '';
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(owner)) {
    throw new ContentRepoConfigError('仓库所有者（owner）格式不正确');
  }
  if (
    repo.length === 0 ||
    repo.length > 100 ||
    repo === '.' ||
    repo === '..' ||
    !/^[A-Za-z0-9._-]+$/.test(repo)
  ) {
    throw new ContentRepoConfigError('仓库名称格式不正确');
  }
  return `${owner}/${repo}`;
}

function splitRepo(repo: string): [string, string] {
  const normalized = normalizeGitHubRepo(repo);
  const slash = normalized.indexOf('/');
  return [normalized.slice(0, slash), normalized.slice(slash + 1)];
}

function normalizeBranch(input: string): string {
  const branch = input.trim();
  return branch.length > 0 ? branch : DEFAULT_BRANCH;
}

/** 目录路径：可为空（仓库根）；不能以 / 开头，不能出现 . / .. 段或反斜杠 */
export function normalizeRepoPath(input: string): string {
  const raw = input.trim();
  if (raw.length === 0) return '';
  if (raw.startsWith('/')) {
    throw new ContentRepoConfigError('目录路径不能以 / 开头');
  }
  if (raw.includes('\\')) {
    throw new ContentRepoConfigError('目录路径请使用 / 分隔');
  }
  const segments = raw.replace(/\/+$/g, '').split('/');
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) {
    throw new ContentRepoConfigError('目录路径不能包含空段、. 或 .. 段');
  }
  return segments.join('/');
}

/* ============================== 对外配置 API ============================== */

/** 是否已配置仓库与令牌（content:status 用；不读取明文令牌） */
export function isContentRepoConfigured(): boolean {
  try {
    const store = readStore();
    return store.repo.length > 0 && store.tokenEnc.length > 0;
  } catch {
    return false;
  }
}

/** 配置视图：只暴露 repo/branch/path/hasToken，永不返回 token 明文或密文 */
export function getContentRepoConfigView(): ContentRepoConfigView {
  try {
    return toView(readStore());
  } catch {
    return toView(emptyStore());
  }
}

/**
 * 保存配置。
 * - token 留空 / undefined：保持旧令牌不变；
 * - token 非空：要求 safeStorage 可用，加密后 base64 写入；
 * - 任何错误消息都不包含 token。
 */
export function saveContentRepoConfig(input: SaveContentRepoConfigReq): ContentRepoConfigView {
  const repo = normalizeGitHubRepo(input.repo);
  const branch = normalizeBranch(input.branch);
  const repoPath = normalizeRepoPath(input.path);

  const existing = readStore();
  let tokenEnc = existing.tokenEnc;
  const token = input.token?.trim() ?? '';
  if (token.length > 0) {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new ContentRepoConfigError('系统加密不可用，无法安全保存令牌');
    }
    try {
      tokenEnc = safeStorage.encryptString(token).toString('base64');
    } catch {
      throw new ContentRepoConfigError('系统加密不可用，无法安全保存令牌');
    }
    if (tokenEnc.length === 0) {
      throw new ContentRepoConfigError('系统加密不可用，无法安全保存令牌');
    }
  }

  const store: ContentRepoConfigStore = { repo, branch, path: repoPath, tokenEnc };
  try {
    writeStore(store);
  } catch {
    throw new ContentRepoConfigError('保存仓库配置失败，请检查数据目录权限');
  }
  return toView(store);
}

function decryptToken(tokenEnc: string): string {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new ContentRepoConfigError('系统加密不可用，无法读取已保存的令牌，请重新保存令牌');
  }
  try {
    const token = safeStorage.decryptString(Buffer.from(tokenEnc, 'base64')).trim();
    if (token.length === 0) throw new Error('empty token');
    return token;
  } catch {
    throw new ContentRepoConfigError('无法解密已保存的 GitHub 令牌，请重新保存令牌');
  }
}

/* ============================== 下载 ============================== */

function serviceCancelRequested(): boolean {
  try {
    return isContentCancelRequested();
  } catch {
    return false;
  }
}

function isCancelled(options: DownloadRepoPackOptions): boolean {
  if (serviceCancelRequested()) return true;
  if (options.shouldCancel === undefined) return false;
  try {
    return options.shouldCancel() === true;
  } catch {
    return false;
  }
}

function throwIfCancelled(options: DownloadRepoPackOptions): void {
  if (isCancelled(options)) throw new ContentCancelledError();
}

function reportProgress(
  onProgress: DownloadRepoPackOptions['onProgress'],
  progress: ContentProgress
): void {
  if (onProgress === undefined) return;
  try {
    onProgress(progress);
  } catch {
    // UI 监听器异常不应中断下载
  }
}

function contentsUrl(repo: string, repoPath: string, fileName: string, branch: string): string {
  const [owner, name] = splitRepo(repo);
  // PDF 的 manifest 路径形如 pdf/xxx.pdf：必须按目录分段编码，整段 encodeURIComponent
  // 会把 `/` 编成 %2F，GitHub contents API 找不到文件。
  const fileSegments = fileName.split('/').filter((segment) => segment !== '');
  const segments = repoPath.length > 0 ? [...repoPath.split('/'), ...fileSegments] : fileSegments;
  const encodedPath = segments.map((segment) => encodeURIComponent(segment)).join('/');
  return `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`;
}

/**
 * 单次 GitHub raw 请求：30s 超时、网络 / 5xx / 429 最多重试 1 次；401/403/404 立即失败。
 * 取消时 abort 并抛 ContentCancelledError；错误文案不含 token / URL query。
 */
async function requestRaw(
  url: string,
  token: string,
  options: DownloadRepoPackOptions,
  maxBytes: number
): Promise<Buffer> {
  let lastError: unknown = null;

  for (let attempt = 0; attempt <= REQUEST_MAX_RETRIES; attempt += 1) {
    throwIfCancelled(options);

    const controller = new AbortController();
    let cancelled = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, REQUEST_TIMEOUT_MS);
    const poll = setInterval(() => {
      if (isCancelled(options)) {
        cancelled = true;
        controller.abort();
      }
    }, CANCEL_POLL_MS);
    timer.unref?.();
    poll.unref?.();

    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github.raw',
          'User-Agent': GITHUB_USER_AGENT,
          'X-GitHub-Api-Version': GITHUB_API_VERSION
        },
        signal: controller.signal
      });

      if (response.status === 401) throw new ContentRepoAccessError(TOKEN_INVALID_MESSAGE);
      if (response.status === 403 || response.status === 429) {
        throw new ContentRepoAccessError(FORBIDDEN_MESSAGE);
      }
      if (response.status === 404) throw new ContentRepoAccessError(NOT_FOUND_MESSAGE);
      if (!response.ok) throw new HttpStatusError(response.status);

      if (isCancelled(options)) throw new ContentCancelledError();
      // S-10：下载不设上限的话，一个超大文件会把主进程内存打满 —— 先看 Content-Length，
      // 再无 Content-Length 时按流式累计字节数，超限立即取消读取并拒绝。
      const declaredHeader = response.headers.get('content-length');
      const declared = declaredHeader === null ? Number.NaN : Number(declaredHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        throw new ContentPackValidationError(
          `内容包文件过大（${formatMb(declared)} > ${formatMb(maxBytes)} 上限），已拒绝下载`
        );
      }
      if (response.body === null) return Buffer.alloc(0);
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value === undefined) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // 取消流的失败不影响「过大」结论
          }
          throw new ContentPackValidationError(
            `内容包文件过大（超过 ${formatMb(maxBytes)} 上限），已拒绝下载`
          );
        }
        chunks.push(value);
      }
      return Buffer.concat(chunks, total);
    } catch (error) {
      if (error instanceof ContentCancelledError) throw error;
      if (cancelled || isCancelled(options)) throw new ContentCancelledError();
      if (error instanceof ContentRepoAccessError) throw error;
      if (error instanceof ContentPackValidationError) throw error;
      lastError = timedOut ? new ContentNetworkError() : error;
      // 继续下一轮重试（最多 1 次）
    } finally {
      clearTimeout(timer);
      clearInterval(poll);
    }
  }

  if (lastError instanceof HttpStatusError) {
    if (lastError.status >= 500) throw new ContentNetworkError();
    throw new ContentRepoConfigError(
      `GitHub 返回错误（HTTP ${lastError.status}），请检查仓库、分支与目录配置`
    );
  }
  throw new ContentNetworkError();
}

const MAX_SHARD_FILE_LENGTH = 255;

function isSafeShardFileName(file: string): boolean {
  if (file.length === 0 || file.length > MAX_SHARD_FILE_LENGTH) return false;
  if (file === '.' || file === '..') return false;
  if (file.toLowerCase() === 'manifest.json') return false;
  if (file.includes('\0')) return false;
  if (file.includes('/') || file.includes('\\')) return false;
  return !path.isAbsolute(file);
}

function parseManifest(
  buffer: Buffer,
  limits: ContentPackLimits = DEFAULT_CONTENT_PACK_LIMITS
): ContentPackManifest {
  if (buffer.length > limits.maxManifestBytes) {
    throw new ContentPackValidationError(
      `内容包 manifest 过大（超过 ${formatMb(limits.maxManifestBytes)} 上限）`
    );
  }
  let raw: unknown;
  try {
    raw = parseJsonText(buffer.toString('utf-8'));
  } catch {
    throw new ContentPackValidationError();
  }
  if (!isRecord(raw)) throw new ContentPackValidationError();
  if (raw['format'] !== 'gongkao-content-pack') throw new ContentPackValidationError();
  if (raw['formatVersion'] !== 1) throw new ContentPackValidationError();

  const packId = raw['packId'];
  if (typeof packId !== 'string' || packId.trim().length === 0) {
    throw new ContentPackValidationError();
  }
  // S-3：packId 会被拼进落盘路径（content-assets/<packId>/…），下载阶段就拒绝穿越型 packId。
  if (!isValidContentPackId(packId)) {
    throw new ContentPackValidationError();
  }

  const shardsRaw = raw['shards'];
  if (!Array.isArray(shardsRaw) || shardsRaw.length === 0) {
    throw new ContentPackValidationError();
  }
  // S-10：分片数量 / 单分片题量上限
  if (shardsRaw.length > limits.maxShards) {
    throw new ContentPackValidationError(
      `内容包分片数量过多（${shardsRaw.length} > ${limits.maxShards} 上限）`
    );
  }

  const shards: ContentPackShard[] = [];
  const seenFiles = new Set<string>();
  for (const item of shardsRaw) {
    if (!isRecord(item)) throw new ContentPackValidationError();
    const file = item['file'];
    const count = item['count'];
    const sha256 = item['sha256'];
    if (typeof file !== 'string' || !isSafeShardFileName(file)) {
      throw new ContentPackValidationError();
    }
    if (typeof count !== 'number' || !Number.isInteger(count) || count <= 0) {
      throw new ContentPackValidationError();
    }
    if (count > limits.maxShardQuestions) {
      throw new ContentPackValidationError(
        `内容包分片 ${file} 的 count 过大（${count} > ${limits.maxShardQuestions} 上限）`
      );
    }
    if (typeof sha256 !== 'string' || !/^[a-fA-F0-9]{64}$/.test(sha256)) {
      throw new ContentPackValidationError();
    }
    if (seenFiles.has(file)) throw new ContentPackValidationError();
    seenFiles.add(file);
    shards.push({ file, count, sha256: sha256.toLowerCase() });
  }

  const name = raw['name'];
  const version = raw['version'];
  const createdAt = raw['createdAt'];
  const questionCount = raw['questionCount'];
  const summedCount = shards.reduce((sum, shard) => sum + shard.count, 0);
  // S-10：题量上限 + questionCount 必须与分片合计一致（旧实现不一致也放行）
  if (summedCount > limits.maxQuestions) {
    throw new ContentPackValidationError(
      `内容包题量过大（${summedCount} > ${limits.maxQuestions} 上限）`
    );
  }
  if (
    typeof questionCount === 'number' &&
    Number.isInteger(questionCount) &&
    questionCount >= 0
  ) {
    if (questionCount > limits.maxQuestions) {
      throw new ContentPackValidationError(
        `内容包题量过大（${questionCount} > ${limits.maxQuestions} 上限）`
      );
    }
    if (questionCount !== summedCount) {
      throw new ContentPackValidationError(
        `内容包题量不一致：questionCount=${questionCount}，分片合计=${summedCount}`
      );
    }
  }

  return {
    format: 'gongkao-content-pack',
    formatVersion: 1,
    packId,
    name: typeof name === 'string' && name.length > 0 ? name : packId,
    version: typeof version === 'string' && version.length > 0 ? version : '0.0.0',
    createdAt: typeof createdAt === 'string' ? createdAt : '',
    questionCount:
      typeof questionCount === 'number' && Number.isInteger(questionCount) && questionCount >= 0
        ? questionCount
        : summedCount,
    shards
  };
}

/**
 * 从配置的 GitHub 私有仓库下载内容包到 userData/content-cache/repo-<timestamp>-*。
 * 成功返回 packDir 与 cleanup；任何失败（含取消）都会先清理临时目录再抛错。
 */
export async function downloadRepoPack(
  options: DownloadRepoPackOptions = {}
): Promise<DownloadedRepoPack> {
  const store = readStore();
  if (store.repo.length === 0) {
    throw new ContentRepoConfigError('尚未配置 GitHub 私有仓库，请先在设置中填写仓库信息');
  }
  if (store.tokenEnc.length === 0) {
    throw new ContentRepoConfigError('尚未配置 GitHub 访问令牌，请先在设置中填写');
  }

  const repo = normalizeGitHubRepo(store.repo);
  const repoPath = normalizeRepoPath(store.path);
  const branch = normalizeBranch(store.branch);
  const token = decryptToken(store.tokenEnc);
  const limits: ContentPackLimits = { ...DEFAULT_CONTENT_PACK_LIMITS, ...(options.limits ?? {}) };

  const cacheRoot = path.join(app.getPath('userData'), 'content-cache');
  mkdirSync(cacheRoot, { recursive: true });
  const packDir = mkdtempSync(path.join(cacheRoot, `repo-${Date.now()}-`));
  const cleanup = (): void => {
    try {
      rmSync(packDir, { recursive: true, force: true });
    } catch {
      // 临时目录清理失败不应覆盖原始错误
    }
  };

  try {
    throwIfCancelled(options);
    reportProgress(options.onProgress, {
      stage: 'download',
      percent: 0,
      message: '正在从 GitHub 下载内容包清单…'
    });

    const manifestBuffer = await requestRaw(
      contentsUrl(repo, repoPath, 'manifest.json', branch),
      token,
      options,
      limits.maxManifestBytes
    );
    const manifest = parseManifest(manifestBuffer, limits);
    writeFileSync(path.join(packDir, 'manifest.json'), manifestBuffer);

    // 原卷 PDF 也在仓库里（manifest.papers[].pdfFile，形如 pdf/xxx.pdf）。
    // 旧实现完全不下载，导入后面板「原卷 PDF」永远打不开；临时目录清理后也无从补救。
    // 注意：parseManifest 只保留分片字段，PDF 列表必须从原始 manifest 读取。
    let papersRaw: unknown = undefined;
    try {
      const rawManifest: unknown = parseJsonText(manifestBuffer.toString('utf-8'));
      if (isRecord(rawManifest)) papersRaw = rawManifest['papers'];
    } catch {
      throw new ContentPackValidationError();
    }
    const pdfFiles = [
      ...new Set(
        (Array.isArray(papersRaw) ? papersRaw : [])
          .map((paper) => (isRecord(paper) ? paper['pdfFile'] : undefined))
          .filter((file): file is string => typeof file === 'string' && file.trim() !== '')
          .map((file) => file.replace(/\\/g, '/'))
      )
    ];
    if (pdfFiles.length > limits.maxPapers) {
      throw new ContentPackValidationError(
        `内容包试卷数量过多（${pdfFiles.length} > ${limits.maxPapers} 上限）`
      );
    }
    const totalSteps = manifest.shards.length + pdfFiles.length + 1;
    const shardTotal = manifest.shards.length;
    reportProgress(options.onProgress, {
      stage: 'download',
      percent: Math.min(99, Math.round((1 / totalSteps) * 100)),
      message: `清单校验通过，准备下载 ${shardTotal} 个分片${pdfFiles.length > 0 ? `与 ${pdfFiles.length} 份原卷` : ''}`,
      current: 0,
      total: totalSteps - 1
    });

    for (let index = 0; index < manifest.shards.length; index += 1) {
      const shard = manifest.shards[index];
      if (shard === undefined) throw new ContentPackValidationError();
      throwIfCancelled(options);

      const shardBuffer = await requestRaw(
        contentsUrl(repo, repoPath, shard.file, branch),
        token,
        options,
        limits.maxShardBytes
      );

      const actualSha256 = createHash('sha256').update(shardBuffer).digest('hex');
      if (actualSha256.toLowerCase() !== shard.sha256) {
        throw new ContentPackValidationError();
      }

      let parsed: unknown;
      try {
        parsed = parseJsonText(shardBuffer.toString('utf-8'));
      } catch {
        throw new ContentPackValidationError();
      }
      if (!Array.isArray(parsed) || parsed.length !== shard.count) {
        throw new ContentPackValidationError();
      }

      writeFileSync(path.join(packDir, shard.file), shardBuffer);
      reportProgress(options.onProgress, {
        stage: 'download',
        percent: Math.min(99, Math.round(((index + 2) / totalSteps) * 100)),
        message: `已下载并校验分片 ${index + 1}/${shardTotal}`,
        current: index + 1,
        total: totalSteps - 1
      });
    }

    for (let index = 0; index < pdfFiles.length; index += 1) {
      const pdfFile = pdfFiles[index];
      if (pdfFile === undefined) continue;
      throwIfCancelled(options);
      if (
        path.isAbsolute(pdfFile) ||
        pdfFile.split('/').includes('..') ||
        !pdfFile.toLowerCase().endsWith('.pdf')
      ) {
        throw new ContentPackValidationError();
      }
      const pdfBuffer = await requestRaw(
        contentsUrl(repo, repoPath, pdfFile, branch),
        token,
        options,
        limits.maxPdfBytes
      );
      if (pdfBuffer.length < 1024) throw new ContentPackValidationError();
      const destination = path.resolve(packDir, pdfFile);
      const relative = path.relative(path.resolve(packDir), destination);
      if (relative.startsWith('..') || path.isAbsolute(relative)) {
        throw new ContentPackValidationError();
      }
      mkdirSync(path.dirname(destination), { recursive: true });
      writeFileSync(destination, pdfBuffer);
      reportProgress(options.onProgress, {
        stage: 'download',
        percent: Math.min(99, Math.round(((manifest.shards.length + index + 2) / totalSteps) * 100)),
        message: `已下载原卷 PDF ${index + 1}/${pdfFiles.length}`,
        current: manifest.shards.length + index + 1,
        total: totalSteps - 1
      });
    }

    reportProgress(options.onProgress, {
      stage: 'download',
      percent: 100,
      message: '内容包下载完成，准备导入题库',
      current: totalSteps - 1,
      total: totalSteps - 1
    });

    return { packDir, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
