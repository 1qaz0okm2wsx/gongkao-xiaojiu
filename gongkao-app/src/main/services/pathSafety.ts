/**
 * services/pathSafety.ts — 真实路径包含性校验（S-3/S-8 纵深加固共用，无 Electron 依赖）。
 *
 * 仅做词法 `path.relative` 不够：根内的目录 junction / 符号链接可以指向根外。
 * `resolveRealFileWithin` 在存在时再用 realpath 复核，并要求是常规文件。
 */
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';

/** 纯词法包含判断（不含 root 自身）。 */
export function isLexicallyWithin(root: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 存在时：词法在根内 → realpath(root) 与 realpath(candidate) 仍在根内 → 必须是常规文件。
 * 不存在 / realpath 抛错 / 是目录 / 经符号链接或目录 junction 逃出根 → null。
 * 返回真实路径（用于读取/复制）；调用方若只需布尔判断用 withinReal。
 */
export function resolveRealFileWithin(root: string, candidate: string): string | null {
  if (!isLexicallyWithin(root, candidate)) return null;
  try {
    const realRoot = realpathSync(root);
    const realCandidate = realpathSync(candidate);
    if (!isLexicallyWithin(realRoot, realCandidate)) return null;
    return statSync(realCandidate).isFile() ? realCandidate : null;
  } catch {
    return null;
  }
}

/** candidate 是否存在且是 root 内的常规文件（含 realpath 复核，防符号链接/目录链接逃逸）。 */
export function withinReal(root: string, candidate: string): boolean {
  return resolveRealFileWithin(root, candidate) !== null;
}
