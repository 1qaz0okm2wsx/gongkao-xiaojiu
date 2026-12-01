/**
 * services/importStaging.ts — 导入暂存区（提示词 3 内存优化）。
 *
 * 背景：此前 `import:parseFile` 把解析出的全部 rows 通过 IPC 回传渲染层，
 * 渲染层确认后再原样传回 `import:execute` —— >10k 条时主/渲染进程各持有一份大数组。
 * 现在：解析结果（JSON rows / CSV 原文）留在主进程暂存区，渲染层只拿
 * stagingToken + 前 50 条预览；execute / remapCsv 凭 token 在主进程侧取用。
 *
 * - 最多同时 3 份（LRU 淘汰最旧），TTL 30 分钟；
 * - 取用即释放（execute 一次导入消费一份，失败需重新选择文件）；
 * - 仅主进程内存态，不落盘（重新解析的成本远低于持久化管理）。
 */
import { randomUUID } from 'node:crypto';
import type { ImportRowError, QuestionImportDto } from '@shared/types';

interface StagedJson {
  kind: 'json';
  rows: QuestionImportDto[];
  /** JSON 解析阶段就失败的行：execute 时必须并入批次失败统计 */
  parseErrors: ImportRowError[];
  fileName: string;
  createdAt: number;
  /** 源文件字节数（字节预算用，不把 rows 再序列化一遍） */
  bytes: number;
}

interface StagedCsv {
  kind: 'csv';
  content: string;
  fileName: string;
  createdAt: number;
  bytes: number;
}

type StagedImport = StagedJson | StagedCsv;

const STAGE_TTL_MS = 30 * 60 * 1000;
const MAX_STAGED = 3;
/** 暂存区总字节预算：超过后按最旧淘汰，避免多份大文件同时常驻内存 */
const MAX_STAGE_BYTES = 512 * 1024 * 1024;

const store = new Map<string, StagedImport>();
let totalBytes = 0;

function evictExpired(): void {
  const now = Date.now();
  for (const [token, staged] of store) {
    if (now - staged.createdAt > STAGE_TTL_MS) {
      totalBytes -= staged.bytes;
      store.delete(token);
    }
  }
  while (store.size >= MAX_STAGED || (totalBytes > MAX_STAGE_BYTES && store.size > 0)) {
    // 淘汰最旧的一份
    let oldestToken: string | null = null;
    let oldestAt = Number.POSITIVE_INFINITY;
    for (const [token, staged] of store) {
      if (staged.createdAt < oldestAt) {
        oldestAt = staged.createdAt;
        oldestToken = token;
      }
    }
    if (oldestToken === null) break;
    const removed = store.get(oldestToken);
    if (removed !== undefined) totalBytes -= removed.bytes;
    store.delete(oldestToken);
  }
}

// 定时清理：用户不再导入时，暂存的大对象不能一直常驻内存。
const cleanupTimer = setInterval(evictExpired, 60_000);
cleanupTimer.unref?.();

function insertStaged(token: string, staged: StagedImport): void {
  totalBytes += staged.bytes;
  store.set(token, staged);
}

/** 暂存 JSON 解析结果，返回令牌 */
export function stageJsonRows(
  rows: QuestionImportDto[],
  fileName: string,
  bytes = 0,
  parseErrors: ImportRowError[] = []
): string {
  evictExpired();
  const token = randomUUID();
  insertStaged(token, {
    kind: 'json',
    rows,
    parseErrors,
    fileName,
    createdAt: Date.now(),
    bytes: Math.max(0, bytes)
  });
  return token;
}

/** 暂存 CSV 原文（重映射时现场重解析，避免保留双份 rows），返回令牌 */
export function stageCsvContent(content: string, fileName: string, bytes = 0): string {
  evictExpired();
  const token = randomUUID();
  insertStaged(token, {
    kind: 'csv',
    content,
    fileName,
    createdAt: Date.now(),
    bytes: Math.max(0, bytes)
  });
  return token;
}

/** 读取时也检查 TTL：不能只在新增暂存时清理，否则不再导入时大数组会常驻内存。 */
function liveStaged(token: string): StagedImport | null {
  const staged = store.get(token);
  if (staged === undefined) return null;
  if (Date.now() - staged.createdAt > STAGE_TTL_MS) {
    totalBytes -= staged.bytes;
    store.delete(token);
    return null;
  }
  return staged;
}

/** 取用 JSON 暂存（取出即释放）；不存在/已过期返回 null */
export function takeStagedJson(
  token: string
): { rows: QuestionImportDto[]; parseErrors: ImportRowError[] } | null {
  const staged = liveStaged(token);
  if (staged === null || staged.kind !== 'json') return null;
  totalBytes -= staged.bytes;
  store.delete(token);
  return { rows: staged.rows, parseErrors: staged.parseErrors };
}

/** 取用 CSV 暂存原文（取出即释放）；不存在/已过期返回 null */
export function takeStagedCsv(token: string): string | null {
  const staged = liveStaged(token);
  if (staged === null || staged.kind !== 'csv') return null;
  totalBytes -= staged.bytes;
  store.delete(token);
  return staged.content;
}

/** 仅读取（不释放）—— remapCsv 刷新预览时使用 */
export function peekStaged(token: string): StagedImport | null {
  return liveStaged(token);
}
