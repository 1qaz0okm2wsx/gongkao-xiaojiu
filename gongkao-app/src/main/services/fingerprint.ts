/**
 * services/fingerprint.ts — 查重指纹（提示词 3）。
 *
 * 归一化规则（提示词 1/3）：
 * 1. trim 去除首尾空白
 * 2. 去除首部题号前缀（“1.” “（1）” “第1题” “一、” 等）
 * 3. 连续空白压缩为单个空格
 * 4. 全角标点统一为半角（仅用于指纹计算，库内保留原始题干）
 *
 * 指纹 = SHA-256(归一化题干) 的十六进制输出。
 * 题干相同但选项不同的两道题仍视为重复（题干是题目身份的核心）。
 */
import { createHash } from 'node:crypto';
import { normalizeStem } from '@shared/text';

export function computeFingerprint(stem: string): string {
  const normalized = normalizeStem(stem);
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}
