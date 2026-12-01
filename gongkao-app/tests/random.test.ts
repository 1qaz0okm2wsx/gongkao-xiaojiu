import { describe, expect, it } from 'vitest';
import { mulberry32, seededShuffle, weightedShuffle } from '@main/services/random';

describe('mulberry32 种子随机', () => {
  it('相同种子产出相同序列', () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    const seqA = [a(), a(), a(), a(), a()];
    const seqB = [b(), b(), b(), b(), b()];
    expect(seqA).toEqual(seqB);
  });

  it('不同种子产出不同序列', () => {
    const a = mulberry32(1);
    const b = mulberry32(2);
    expect([a(), a(), a()]).not.toEqual([b(), b(), b()]);
  });

  it('输出范围 [0, 1)', () => {
    const rng = mulberry32(7);
    for (let i = 0; i < 1000; i += 1) {
      const v = rng();
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });
});

describe('seededShuffle', () => {
  it('不修改原数组且元素集合不变', () => {
    const src = [1, 2, 3, 4, 5, 6, 7, 8];
    const copy = [...src];
    const out = seededShuffle(src, mulberry32(99));
    expect(src).toEqual(copy);
    expect([...out].sort((a, b) => a - b)).toEqual(copy);
  });

  it('相同种子洗牌结果一致', () => {
    const src = Array.from({ length: 50 }, (_, i) => i);
    expect(seededShuffle(src, mulberry32(5))).toEqual(seededShuffle(src, mulberry32(5)));
  });
});

describe('weightedShuffle', () => {
  it('权重越大的项整体越靠前（统计性验证）', () => {
    const items = ['low', 'high'];
    let highFirst = 0;
    for (let trial = 0; trial < 200; trial += 1) {
      const out = weightedShuffle(items, (item) => (item === 'high' ? 10 : 1), mulberry32(trial));
      if (out[0] === 'high') highFirst += 1;
    }
    // 权重 10:1，排第一概率应远超 50%
    expect(highFirst).toBeGreaterThan(140);
  });

  it('全零权重退化为洗牌且不丢失元素', () => {
    const out = weightedShuffle([1, 2, 3], () => 0, mulberry32(3));
    expect([...out].sort((a, b) => a - b)).toEqual([1, 2, 3]);
  });

  it('limit 只返回目标题量且不重复（避免整池排序）', () => {
    const items = Array.from({ length: 1000 }, (_, i) => ({ id: i, weight: (i % 5) + 1 }));
    const picked = weightedShuffle(items, (item) => item.weight, mulberry32(42), 10);
    expect(picked).toHaveLength(10);
    expect(new Set(picked.map((item) => item.id)).size).toBe(10);
  });
});
