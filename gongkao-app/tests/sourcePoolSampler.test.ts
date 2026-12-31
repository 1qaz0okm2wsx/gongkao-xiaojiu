/**
 * tests/sourcePoolSampler.test.ts — 智能组卷抽题池纯函数。
 *
 * 重点验证：章节区间构建、按题量抽样、过滤/排除、跨卷复用去重、边界不越界。
 * 这些测试不依赖 Electron / SQLite / 真实题库，跑得很快。
 */
import { describe, expect, it } from 'vitest';
import {
  buildSourcePoolSegments,
  sampleSourceSegments,
  type SourcePoolPaper,
  type SourcePoolSegment
} from '@main/services/sourcePoolSampler';

function moduleOf(name: string): 'verbal' | 'quantitative' {
  return name.includes('言语') ? 'verbal' : 'quantitative';
}

function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

const SEGMENTS: SourcePoolSegment[] = [
  {
    paperId: 1,
    module: 'verbal',
    start: 0,
    count: 2,
    year: 2020,
    difficulty: 3,
    region: '国考',
    timePer: 60
  },
  {
    paperId: 2,
    module: 'verbal',
    start: 0,
    count: 3,
    year: 2021,
    difficulty: 4,
    region: '省考',
    timePer: 90
  }
];

const PAPERS = new Map([
  [1, { paperId: 1, questionIds: [101, 102] }],
  [2, { paperId: 2, questionIds: [201, 202, 203] }]
]);

describe('buildSourcePoolSegments', () => {
  it('按章节生成区间，并按 questionIds 实际长度截断', () => {
    const papers: SourcePoolPaper[] = [
      {
        paperId: 1,
        year: 2020,
        difficulty: 3,
        region: '国考',
        questionIds: [11, 12, 13],
        chapters: [
          { name: '言语理解与表达', questionCount: 2, timeSeconds: 120 },
          { name: '数量关系', questionCount: 2, timeSeconds: 100 }
        ]
      }
    ];
    const byModule = buildSourcePoolSegments(papers, moduleOf);
    const verbal = byModule.get('verbal') ?? [];
    const quantitative = byModule.get('quantitative') ?? [];
    expect(verbal).toHaveLength(1);
    expect(verbal[0]).toMatchObject({ paperId: 1, start: 0, count: 2, timePer: 60 });
    expect(quantitative).toHaveLength(1);
    // 声明 2 题但只剩 1 个题号，必须截断成 1，不能越界
    expect(quantitative[0]).toMatchObject({ paperId: 1, start: 2, count: 1, timePer: 50 });
  });

  it('空章节不生成区间；questionIds 用完后停止', () => {
    const papers: SourcePoolPaper[] = [
      {
        paperId: 2,
        year: 2021,
        difficulty: 4,
        region: '省考',
        questionIds: [21],
        chapters: [
          { name: '言语理解与表达', questionCount: 0 },
          { name: '数量关系', questionCount: 1 },
          { name: '言语理解与表达', questionCount: 5 }
        ]
      }
    ];
    const byModule = buildSourcePoolSegments(papers, moduleOf);
    expect(byModule.get('verbal')).toBeUndefined();
    expect(byModule.get('quantitative')?.[0]).toMatchObject({ start: 0, count: 1 });
  });
});

describe('sampleSourceSegments', () => {
  it('按题量抽满指定数量，且不重复', () => {
    const result = sampleSourceSegments(SEGMENTS, PAPERS, 5, new Set(), null, lcg(7));
    expect(result.available).toBe(5);
    expect(result.picked).toHaveLength(5);
    expect(new Set(result.picked.map((item) => item.externalId)).size).toBe(5);
    for (const item of result.picked) {
      expect(item.module).toBe('verbal');
      expect(item.timeSeconds).toBeGreaterThan(0);
    }
  });

  it('需求超过可用题量时只返回可用题，不会死循环', () => {
    const result = sampleSourceSegments(SEGMENTS, PAPERS, 99, new Set(), null, lcg(1));
    expect(result.picked).toHaveLength(5);
  });

  it('尊重已用集合，跨卷复用的同一题号不会重复', () => {
    const used = new Set(['101']);
    const result = sampleSourceSegments(SEGMENTS, PAPERS, 4, used, null, lcg(3));
    expect(result.picked.map((item) => item.externalId)).not.toContain('101');
    expect(new Set(result.picked.map((item) => item.externalId)).size).toBe(result.picked.length);
  });

  it('尊重避重集合；大量排除时兜底扫描仍能抽到剩余题', () => {
    const recent = new Set(['201', '202', '203', '101']);
    const result = sampleSourceSegments(SEGMENTS, PAPERS, 1, new Set(), recent, lcg(9));
    expect(result.picked).toHaveLength(1);
    expect(result.picked[0]?.externalId).toBe('102');
  });

  it('相同种子得到相同结果（随机种子可复现）', () => {
    const first = sampleSourceSegments(SEGMENTS, PAPERS, 3, new Set(), null, lcg(42));
    const second = sampleSourceSegments(SEGMENTS, PAPERS, 3, new Set(), null, lcg(42));
    expect(first.picked.map((item) => item.externalId)).toEqual(
      second.picked.map((item) => item.externalId)
    );
  });
});
describe('P2-64 兜底扫描按权重优先', () => {
  it('拒绝重试耗尽后的兜底也优先高权重区间（不再均匀随机起点）', () => {
    const segs: SourcePoolSegment[] = [
      { paperId: 1, module: 'verbal', start: 0, count: 1, year: 2020, difficulty: 3, region: '国考', timePer: 60 },
      { paperId: 2, module: 'verbal', start: 0, count: 1, year: 2020, difficulty: 3, region: '国考', timePer: 60 },
      { paperId: 3, module: 'verbal', start: 0, count: 1, year: 2026, difficulty: 3, region: '国考', timePer: 60 }
    ];
    const papers = new Map([
      [1, { paperId: 1, questionIds: [101] }],
      [2, { paperId: 2, questionIds: [201] }],
      [3, { paperId: 3, questionIds: [301] }]
    ]);
    const weights = new Map([
      [1, 1],
      [2, 1],
      [3, 10]
    ]);
    // rng 恒为 0：主循环每次都命中第一个区间（已被 used 占住）→ 2000 次后进入兜底
    const result = sampleSourceSegments(
      segs,
      papers,
      2,
      new Set(['101']),
      null,
      () => 0,
      (segment) => weights.get(segment.paperId) ?? 1
    );
    expect(result.picked.map((item) => item.externalId)).toEqual(['301', '201']);
  });
});
