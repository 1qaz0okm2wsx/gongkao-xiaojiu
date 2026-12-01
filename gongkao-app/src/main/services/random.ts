/**
 * services/random.ts — 可复现的种子随机工具（提示词 5）。
 * 禁止在可复现逻辑中使用 Math.random，全部走 mulberry32 PRNG。
 */

/**
 * mulberry32 PRNG：确定性伪随机数生成器。
 * 相同 seed 产出完全相同的序列，保证“相同参数 + 相同种子 => 相同组卷结果”。
 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type Rng = () => number;

/** Fisher–Yates 洗牌：返回新数组，不修改输入 */
export function seededShuffle<T>(items: readonly T[], rng: Rng): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = out[i];
    const picked = out[j];
    if (tmp === undefined || picked === undefined) continue; // noUncheckedIndexedAccess 防御
    out[i] = picked;
    out[j] = tmp;
  }
  return out;
}

/**
 * 加权不放回抽样（Efraimidis–Spirakis）：每个条目生成 key = U^(1/w)，
 * 取 key 最大的 k 个即为按权重加权的随机样本。
 * 复杂度 O(n log n)，与题池规模线性相关；旧实现每轮 reduce + splice 是 O(n²)，
 * 在 8.8 万题题库上会造成主进程长时间卡死。
 */
export function weightedShuffle<T>(
  items: readonly T[],
  weightOf: (item: T) => number,
  rng: Rng,
  limit: number = items.length
): T[] {
  const k = Math.min(items.length, Math.max(0, Math.floor(limit)));
  if (k === 0) return [];
  if (items.length === 0) return [];
  const keyed = items.map((item) => {
    const weight = Math.max(0, weightOf(item));
    // weight=0 的条目 key=0：只有在正权重条目不足 k 时才会被选中
    const u = Math.max(rng(), Number.MIN_VALUE);
    return { item, weight, key: weight <= 0 ? 0 : Math.pow(u, 1 / weight) };
  });
  if (keyed.every((entry) => entry.weight <= 0)) {
    // 全部权重为 0：退化为均匀随机抽样
    return seededShuffle(items, rng).slice(0, k);
  }
  keyed.sort((a, b) => b.key - a.key);
  return keyed.slice(0, k).map((entry) => entry.item);
}

/** 从已洗牌数组中取前 n 个 */
export function take<T>(items: readonly T[], n: number): T[] {
  return items.slice(0, Math.max(0, n));
}
