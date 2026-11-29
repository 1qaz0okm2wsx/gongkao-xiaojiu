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
import type { QuestionImportDto } from '@shared/types';

interface StagedJson {
  kind: 'json';
  rows: QuestionImportDto[];
  fileName: string;
  createdAt: number;
}

interface StagedCsv {
  kind: 'csv';
  content: string;
  fileName: string;
  createdAt: number;
}

type StagedImport = StagedJson | StagedCsv;

const STAGE_TTL_MS = 30 * 60 * 1000;
const MAX_STAGED = 3;

const store = new Map<string, StagedImport>();

function evictExpired(): void {
  const now = Date.now();
  for (const [token, staged] of store) {
    if (now - staged.createdAt > STAGE_TTL_MS) store.delete(token);
  }
  while (store.size >= MAX_STAGED) {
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
    store.delete(oldestToken);
  }
}

/** 暂存 JSON 解析结果，返回令牌 */
export function stageJsonRows(rows: QuestionImportDto[], fileName: string): string {
  evictExpired();
  const token = randomUUID();
  store.set(token, { kind: 'json', rows, fileName, createdAt: Date.now() });
  return token;
}

/** 暂存 CSV 原文（重映射时现场重解析，避免保留双份 rows），返回令牌 */
export function stageCsvContent(content: string, fileName: string): string {
  evictExpired();
  const token = randomUUID();
  store.set(token, { kind: 'csv', content, fileName, createdAt: Date.now() });
  return token;
}

/** 读取时也检查 TTL：不能只在新增暂存时清理，否则不再导入时大数组会常驻内存。 */
function liveStaged(token: string): StagedImport | null {
  const staged = store.get(token);
  if (staged === undefined) return null;
  if (Date.now() - staged.createdAt > STAGE_TTL_MS) {
    store.delete(token);
    return null;
  }
  return staged;
}

/** 取用 JSON 暂存（取出即释放）；不存在/已过期返回 null */
export function takeStagedJson(token: string): QuestionImportDto[] | null {
  const staged = liveStaged(token);
  if (staged === null || staged.kind !== 'json') return null;
  store.delete(token);
  return staged.rows;
}

/** 取用 CSV 暂存原文（取出即释放）；不存在/已过期返回 null */
export function takeStagedCsv(token: string): string | null {
  const staged = liveStaged(token);
  if (staged === null || staged.kind !== 'csv') return null;
  store.delete(token);
  return staged.content;
}

/** 仅读取（不释放）—— remapCsv 刷新预览时使用 */
export function peekStaged(token: string): StagedImport | null {
  return liveStaged(token);
}
