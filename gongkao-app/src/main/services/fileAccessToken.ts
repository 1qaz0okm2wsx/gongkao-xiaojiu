/**
 * services/fileAccessToken.ts — 文件选择凭证。
 *
 * 渲染进程只能通过主进程 dialog 取得本机路径；import:parseFile 必须携带同一
 * sender 的短期单次 token，且 path 必须与签发时一致，防止被注入的渲染层自行
 * 指定任意本地文件读取。token 只保存在主进程内存，不落盘。
 */
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';

interface FileAccessGrant {
  path: string;
  senderId: number;
  expiresAt: number;
}

const TOKEN_TTL_MS = 5 * 60 * 1000;
const grants = new Map<string, FileAccessGrant>();

function prune(now: number): void {
  for (const [token, grant] of grants) {
    if (grant.expiresAt <= now) grants.delete(token);
  }
}

/** 主进程文件对话框成功后签发；senderId 绑定当前 webContents。 */
export function issueFileToken(filePath: string, senderId: number): string {
  prune(Date.now());
  const token = randomUUID();
  grants.set(token, {
    path: resolve(filePath),
    senderId,
    expiresAt: Date.now() + TOKEN_TTL_MS
  });
  return token;
}

/** 单次消费；token、路径或 sender 任一不匹配都拒绝。 */
export function consumeFileToken(token: string, filePath: string, senderId: number): void {
  const now = Date.now();
  prune(now);
  const grant = grants.get(token);
  if (grant === undefined) throw new Error('文件选择凭证无效或已过期，请重新选择文件');
  grants.delete(token);
  if (grant.expiresAt <= now) throw new Error('文件选择凭证已过期，请重新选择文件');
  if (grant.senderId !== senderId) throw new Error('文件选择凭证与当前窗口不匹配，请重新选择文件');
  if (grant.path !== resolve(filePath)) throw new Error('文件路径与文件选择凭证不一致，请重新选择文件');
}