/**
 * services/importTextScan.ts — 导入文本的零解析预扫描（S-10，纯函数、无依赖）。
 *
 * JSON.parse 无法中途放弃：一个几万条元素的小对象数组能通过文件大小检查，却能把主进程
 * 堆撑爆。这里用 O(n) 时间 / O(1) 内存的状态机统计「顶层数组元素个数」，超过 maxRows
 * 立即返回，调用方在 JSON.parse 之前拒绝。只用于「超限即拒绝」，不会拒绝合法且 ≤ 上限的 JSON。
 */

/**
 * 统计 JSON 顶层数组元素个数（不解析 JSON）。
 * 返回 -1 表示顶层不是数组（单个对象/标量，调用方按原逻辑包成 1 条）。
 * 计数超过 stopAfter 时立即返回（返回值 > stopAfter）。
 */
export function countJsonTopLevelItems(text: string, stopAfter: number): number {
  let i = 0;
  const n = text.length;
  if (n > 0 && text.charCodeAt(0) === 0xfeff) i = 1; // BOM
  const isWs = (ch: string): boolean =>
    ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t' || ch === '\f' || ch === '\v';
  while (i < n && isWs(text[i] as string)) i += 1;
  if (i >= n || text[i] !== '[') return -1;
  i += 1;
  let count = 0;
  let depth = 0; // 当前元素内部的 []/{} 嵌套深度
  let inString = false;
  let inElement = false; // 当前元素是否已遇到首个非空白字符

  for (; i < n; i += 1) {
    const ch = text[i] as string;
    if (inString) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (isWs(ch)) continue;
    if (ch === '"') {
      inString = true;
      if (depth === 0 && !inElement) {
        inElement = true;
        count += 1;
        if (count > stopAfter) return count;
      }
      continue;
    }
    if (depth === 0) {
      if (ch === ']') break;
      if (ch === ',') {
        inElement = false;
        continue;
      }
      if (!inElement) {
        inElement = true;
        count += 1;
        if (count > stopAfter) return count;
      }
      if (ch === '{' || ch === '[') depth = 1;
      continue;
    }
    if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') depth -= 1;
  }
  return count;
}
