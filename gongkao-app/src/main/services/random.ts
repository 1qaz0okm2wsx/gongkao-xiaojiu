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
 * 加权不放回抽样：按权重降序的“加权洗牌”。
 * 返回按被抽中概率排序的数组（前 k 个即权重 Top-k 抽样结果）。
 */
export function weightedShuffle<T>(items: readonly T[], weightOf: (item: T) => number, rng: Rng): T[] {
  type Node = { item: T; weight: number };
  const pool: Node[] = items.map((item) => ({ item, weight: Math.max(0, weightOf(item)) }));
  const out: T[] = [];
  while (pool.length > 0) {
    const total = pool.reduce((sum, n) => sum + n.weight, 0);
    if (total <= 0) {
      // 全部权重为 0：随机洗牌剩余项
      out.push(...seededShuffle(pool.map((n) => n.item), rng));
      break;
    }
    let cursor = rng() * total;
    let pickedIndex = 0;
    for (let i = 0; i < pool.length; i += 1) {
      const node = pool[i];
      if (node === undefined) continue;
      cursor -= node.weight;
      if (cursor <= 0) {
        pickedIndex = i;
        break;
      }
      pickedIndex = i; // 浮点兜底：落在末尾时取最后一项
    }
    const picked = pool[pickedIndex];
    if (picked === undefined) break;
    out.push(picked.item);
    pool.splice(pickedIndex, 1);
  }
  return out;
}

/** 从已洗牌数组中取前 n 个 */
export function take<T>(items: readonly T[], n: number): T[] {
  return items.slice(0, Math.max(0, n));
}
