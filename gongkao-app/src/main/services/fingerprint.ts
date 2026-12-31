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

/**
 * 内容包题目的指纹：默认与 computeFingerprint 一致；
 * 当题干在不同题目间完全相同时（例如资料分析的「能够从上述资料中推出的是：」），
 * 内容包生成器会为每题写入 fingerprintKey（Fenbi 题目 id），避免把不同题静默合并。
 */
export function computeDtoFingerprint(dto: {
  stem: string;
  fingerprintKey?: string | undefined;
  dedupeKey?: string | undefined;
}): string {
  // 导出 -> 导入：dedupeKey 已经是库内指纹（可能是 keep 变体），必须原样使用。
  // P2-45：只接受合法的库内指纹形态（64 位 sha256 hex，可带 #keepN 变体后缀）；
  // 构造的导入文件写任意 dedupeKey 会让十万题撞同一个唯一索引 / 绕过指纹语义，一律忽略。
  const dedupe = dto.dedupeKey?.trim() ?? '';
  if (dedupe !== '' && /^[A-Za-z0-9][A-Za-z0-9._:#-]{0,199}$/.test(dedupe)) return dedupe;
  const key = dto.fingerprintKey?.trim() ?? '';
  return computeFingerprint(key === '' ? dto.stem : `${dto.stem}
#fingerprint:${key}`);
}
