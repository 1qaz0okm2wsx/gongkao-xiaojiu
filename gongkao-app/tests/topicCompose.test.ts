/**
 * tests/topicCompose.test.ts — 专题多考点随机组卷（纯函数，真实组卷引擎）。
 */
import { describe, expect, it } from 'vitest';
import type { ComposerQuestion } from '@main/services/paperComposer';
import { composePaper } from '@main/services/paperComposer';

function pool(): ComposerQuestion[] {
  const rows: ComposerQuestion[] = [];
  for (let i = 0; i < 12; i += 1) {
    rows.push({
      id: `v${i}`,
      type: 'single_choice',
      module: 'verbal',
      subModule: i < 6 ? '主旨概括' : '逻辑填空',
      difficulty: (i % 5) + 1,
      source: '2024 国考 副省级',
      year: 2024,
      hasImages: i % 3 === 0,
      region: '国考'
    });
  }
  for (let i = 0; i < 6; i += 1) {
    rows.push({
      id: `d${i}`,
      type: 'single_choice',
      module: 'data_analysis',
      subModule: '增长率',
      difficulty: (i % 5) + 1,
      source: '2023 山东 省考',
      year: 2023,
      hasImages: false,
      region: '山东'
    });
  }
  return rows;
}

describe('专题多考点组卷', () => {
  it('按考点分配题量，且不拿其他考点凑数', () => {
    const result = composePaper({
      config: {
        mode: 'topic',
        targets: [
          { module: 'verbal', subModule: '主旨概括', count: 4 },
          { module: 'data_analysis', subModule: '增长率', count: 3 }
        ],
        seed: 42
      },
      pool: pool(),
      recentlyUsedIds: []
    });
    expect(result.questionIds).toHaveLength(7);
    const picked = result.questionIds;
    expect(picked.filter((id) => id.startsWith('v'))).toHaveLength(4);
    expect(picked.filter((id) => id.startsWith('d'))).toHaveLength(3);
    expect(result.meta.warnings).toEqual([]);
  });

  it('同一随机种子可复现，不同种子会得到不同抽题', () => {
    const config = {
      mode: 'topic' as const,
      targets: [
        { module: 'verbal' as const, subModule: '主旨概括', count: 3 },
        { module: 'verbal' as const, subModule: '逻辑填空', count: 3 }
      ],
      seed: 7
    };
    const first = composePaper({ config, pool: pool(), recentlyUsedIds: [] });
    const second = composePaper({ config, pool: pool(), recentlyUsedIds: [] });
    expect(second.questionIds).toEqual(first.questionIds);

    const other = composePaper({
      config: { ...config, seed: 8 },
      pool: pool(),
      recentlyUsedIds: []
    });
    expect(other.questionIds).not.toEqual(first.questionIds);
  });

  it('题量不足时明确 warning，不静默少题', () => {
    const result = composePaper({
      config: {
        mode: 'topic',
        targets: [{ module: 'verbal', subModule: '主旨概括', count: 10 }],
        seed: 1
      },
      pool: pool(),
      recentlyUsedIds: []
    });
    expect(result.questionIds).toHaveLength(6);
    expect(result.meta.warnings[0]).toContain('题量不足');
  });
});
