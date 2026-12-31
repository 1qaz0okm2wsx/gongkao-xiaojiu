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

/**
 * 估算 JSON rows 在 V8 里的实际占用。
 *
 * 源文件大小不等于内存：JS 字符串是 UTF-16（2 字节/字符），且 base64 图片在
 * 题干/材料里会被完整保留。只按文件字节计预算，含大图题库会低估到一半以下。
 * 这里逐字段累加字符串长度，不把 rows 再 JSON.stringify 一遍。
 */
function estimateRowsBytes(rows: readonly QuestionImportDto[]): number {
  let bytes = 0;
  for (const row of rows) {
    bytes += 256; // 对象/数组头等固定开销的粗估
    // P2-40：漏算过的字段全部计入（UTF-16 ×2）
    const fields = [
      row.stem,
      row.explanation,
      row.material,
      row.source,
      row.subModule,
      row.groupId,
      row.paperKey,
      row.fingerprintKey,
      row.dedupeKey,
      row.region,
      row.externalId
    ];
    for (const value of fields) {
      if (typeof value === 'string') bytes += value.length * 2;
    }
    if (row.options !== null && row.options !== undefined) {
      for (const value of Object.values(row.options)) {
        if (typeof value === 'string') bytes += value.length * 2;
      }
    }
    if (typeof row.correctAnswer === 'string') {
      bytes += row.correctAnswer.length * 2;
    } else if (Array.isArray(row.correctAnswer)) {
      for (const value of row.correctAnswer) bytes += String(value).length * 2;
    }
    if (Array.isArray(row.tags)) {
      for (const value of row.tags) bytes += String(value).length * 2;
    }
  }
  return bytes;
}

const store = new Map<string, StagedImport>();
let totalBytes = 0;

function evictExpired(): void {
  const now = Date.now();
  for (const [token, staged] of store) {
    if (now - staged.createdAt > STAGE_TTL_MS) {
      totalBytes = Math.max(0, totalBytes - staged.bytes);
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
    if (removed !== undefined) totalBytes = Math.max(0, totalBytes - removed.bytes);
    store.delete(oldestToken);
  }
}

// 定时清理：用户不再导入时，暂存的大对象不能一直常驻内存。
const cleanupTimer = setInterval(evictExpired, 60_000);
cleanupTimer.unref?.();

function insertStaged(token: string, staged: StagedImport): void {
  // P2-63：插入前按「已有 + 本次」的预算淘汰，避免插入后总量超过 MAX_STAGE_BYTES / 容量上限
  evictExpired();
  while (store.size > 0 && (store.size >= MAX_STAGED || totalBytes + staged.bytes > MAX_STAGE_BYTES)) {
    let oldestToken: string | null = null;
    let oldestAt = Number.POSITIVE_INFINITY;
    for (const [key, item] of store) {
      if (item.createdAt < oldestAt) {
        oldestAt = item.createdAt;
        oldestToken = key;
      }
    }
    if (oldestToken === null) break;
    const removed = store.get(oldestToken);
    if (removed !== undefined) totalBytes = Math.max(0, totalBytes - removed.bytes);
    store.delete(oldestToken);
  }
  totalBytes = Math.max(0, totalBytes) + staged.bytes;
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
    // 文件字节数与内存占用取较大值，避免含 base64 图片时低估 2 倍以上。
    bytes: Math.max(0, bytes, estimateRowsBytes(rows))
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
    totalBytes = Math.max(0, totalBytes - staged.bytes);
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
  totalBytes = Math.max(0, totalBytes - staged.bytes);
  store.delete(token);
  return { rows: staged.rows, parseErrors: staged.parseErrors };
}

/** 取用 CSV 暂存原文（取出即释放）；不存在/已过期返回 null */
export function takeStagedCsv(token: string): string | null {
  const staged = liveStaged(token);
  if (staged === null || staged.kind !== 'csv') return null;
  totalBytes = Math.max(0, totalBytes - staged.bytes);
  store.delete(token);
  return staged.content;
}

/** 仅读取（不释放）—— remapCsv 刷新预览时使用 */
export function peekStaged(token: string): StagedImport | null {
  return liveStaged(token);
}
