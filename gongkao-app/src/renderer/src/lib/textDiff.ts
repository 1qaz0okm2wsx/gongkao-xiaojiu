/**
 * lib/textDiff.ts — 行级 LCS diff（申论草稿版本对比用）。
 * 申论草稿按段落/行切分后通常 <200 行，O(n*m) DP 足够；返回逐行差异序列供 UI 红绿渲染。
 */

export type DiffLineType = 'same' | 'add' | 'del';

export interface DiffLine {
  type: DiffLineType;
  text: string;
}

/** 超过该规模不再分配 (n+1)*(m+1) DP（大段作答会直接 OOM/卡死界面） */
const MAX_DIFF_LINES = 2000;
const MAX_DIFF_CELLS = 4_000_000;

/** 超大规模时的线性兜底：公共前缀/后缀标 same，中间整体视为删除+新增。 */
function coarseDiff(a: readonly string[], b: readonly string[]): DiffLine[] {
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const out: DiffLine[] = [];
  for (let i = 0; i < prefix; i += 1) out.push({ type: 'same', text: a[i] ?? '' });
  for (let i = prefix; i < a.length - suffix; i += 1) out.push({ type: 'del', text: a[i] ?? '' });
  for (let i = prefix; i < b.length - suffix; i += 1) out.push({ type: 'add', text: b[i] ?? '' });
  for (let i = a.length - suffix; i < a.length; i += 1) {
    out.push({ type: 'same', text: a[i] ?? '' });
  }
  return out;
}

/**
 * 对比两段文本（按 \n 切行）：
 * same=两版一致；del=旧版有、新版删改；add=新版新增/改后。
 * 空文本视为 0 行；相邻 del+add 即为"修改段"。
 */
export function diffLines(oldText: string, newText: string): DiffLine[] {
  const a = oldText.length === 0 ? [] : oldText.split('\n');
  const b = newText.length === 0 ? [] : newText.split('\n');
  const n = a.length;
  const m = b.length;

  // 作答区没有行数上限：超过阈值时用线性兜底，避免 n*m 的数组把渲染进程打爆。
  if (n > MAX_DIFF_LINES || m > MAX_DIFF_LINES || n * m > MAX_DIFF_CELLS) {
    return coarseDiff(a, b);
  }

  // dp[i][j] = a[i..] 与 b[j..] 的最长公共子序列长度
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    const ai = a[i];
    const dpRow = dp[i];
    const dpNext = dp[i + 1];
    if (ai === undefined || dpRow === undefined || dpNext === undefined) break;
    for (let j = m - 1; j >= 0; j--) {
      const bj = b[j];
      if (bj === undefined) break;
      dpRow[j] = ai === bj ? (dpNext[j + 1] ?? 0) + 1 : Math.max(dpNext[j] ?? 0, dpRow[j + 1] ?? 0);
    }
  }

  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    const ai = a[i];
    const bj = b[j];
    if (ai === undefined || bj === undefined) break;
    if (ai === bj) {
      out.push({ type: 'same', text: ai });
      i += 1;
      j += 1;
    } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
      out.push({ type: 'del', text: ai });
      i += 1;
    } else {
      out.push({ type: 'add', text: bj });
      j += 1;
    }
  }
  while (i < n) {
    const ai = a[i];
    if (ai === undefined) break;
    out.push({ type: 'del', text: ai });
    i += 1;
  }
  while (j < m) {
    const bj = b[j];
    if (bj === undefined) break;
    out.push({ type: 'add', text: bj });
    j += 1;
  }
  return out;
}

/** diff 统计：新增/删除行数（弹窗头部摘要用） */
export function diffStats(lines: readonly DiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.type === 'add') added += 1;
    else if (line.type === 'del') removed += 1;
  }
  return { added, removed };
}
