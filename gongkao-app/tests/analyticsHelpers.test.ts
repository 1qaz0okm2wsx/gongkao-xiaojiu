import { describe, expect, it } from 'vitest';
import {
  buildRadar,
  classifyPriority,
  computeStreak,
  sessionScore,
  stdDev,
  subModuleStatus
} from '@main/services/analytics';
import { countEssayWords, normalizeStem, truncate } from '@shared/text';
import type { ModuleSummary } from '@shared/types';

function summary(partial: Partial<ModuleSummary> & { module: ModuleSummary['module'] }): ModuleSummary {
  return {
    accuracy: 0,
    answered: 0,
    correct: 0,
    avgTime: 0,
    timeStd: 0,
    trend: [],
    priority: 'low',
    ...partial
  };
}

describe('stdDev', () => {
  it('标准差计算', () => {
    expect(stdDev([2, 4, 4, 4, 5, 5, 7, 9])).toBeCloseTo(2, 5);
    expect(stdDev([5])).toBe(0);
    expect(stdDev([])).toBe(0);
  });
});

describe('classifyPriority 薄弱优先级', () => {
  it('正确率<60% 且用时偏高 -> high', () => {
    expect(classifyPriority(0.5, 90, 60)).toBe('high');
  });
  it('正确率<60% 但用时不高 -> medium（60-75 区间不满足，落入 low）', () => {
    // 正确率 0.5 低于 0.6 但用时低于全局平均，且不高于 1.3 倍 -> low
    expect(classifyPriority(0.5, 60, 60)).toBe('low');
  });
  it('正确率 60-75% -> medium', () => {
    expect(classifyPriority(0.65, 50, 60)).toBe('medium');
  });
  it('用时明显偏高（>1.3x）-> medium', () => {
    expect(classifyPriority(0.9, 100, 60)).toBe('medium');
  });
  it('正常表现 -> low', () => {
    expect(classifyPriority(0.85, 50, 60)).toBe('low');
  });
});

describe('buildRadar 能力雷达', () => {
  it('包含模块正确率、用时效率与稳定度维度', () => {
    const dims = buildRadar([
      summary({ module: 'verbal', answered: 10, accuracy: 0.8, avgTime: 50, timeStd: 10 }),
      summary({ module: 'quantitative', answered: 5, accuracy: 0.4, avgTime: 100, timeStd: 60 })
    ]);
    expect(dims.some((d) => d.label === '言语理解')).toBe(true);
    expect(dims.some((d) => d.label.includes('用时效率'))).toBe(true);
    expect(dims.some((d) => d.label === '整体稳定度')).toBe(true);
    // 无数据模块不进入雷达
    expect(dims.some((d) => d.label === '判断推理')).toBe(false);
  });
});

describe('normalizeStem', () => {
  it('去除题号前缀并压缩空白', () => {
    expect(normalizeStem('  12、 下列   正确的是 ')).toBe('下列 正确的是');
    expect(normalizeStem('第3题：下列正确的是')).toBe('下列正确的是');
    expect(normalizeStem('（5）下列正确的是')).toBe('下列正确的是');
  });
  it('全角标点统一为半角，紧邻标点的空格删除', () => {
    expect(normalizeStem('甲、乙、丙。')).toBe('甲,乙,丙.');
    expect(normalizeStem('正确的是( )：A')).toBe(normalizeStem('正确的是(): A'));
  });
});

describe('countEssayWords 申论字数统计', () => {
  it('汉字、标点、字母数字各计 1，连续空白计 1', () => {
    expect(countEssayWords('')).toBe(0);
    expect(countEssayWords('你好')).toBe(2);
    expect(countEssayWords('你好，世界！')).toBe(6);
    expect(countEssayWords('abc 123')).toBe(7); // a b c 空白段 1 2 3
    expect(countEssayWords('你   好')).toBe(3); // 你 空白段 好
    expect(countEssayWords('  ')).toBe(1);
    expect(countEssayWords('汉字english，标点。')).toBe(13); // 汉字2 + english7 + ，1 + 标点2 + 。1
  });
});

describe('truncate', () => {
  it('超长截断并追加省略号', () => {
    expect(truncate('abcdef', 3)).toBe('abc…');
    expect(truncate('abc', 5)).toBe('abc');
  });
});

describe('连续学习天数 computeStreak', () => {
  const at = (y: number, m: number, d: number): number => new Date(y, m - 1, d, 12, 0, 0).getTime();
  const now = at(2026, 11, 26);

  it('今天学过：从今天往前连续计数', () => {
    expect(computeStreak(['2026-11-26', '2026-11-25', '2026-11-24'], now)).toBe(3);
  });

  it('今天还没学但昨天学过：不打断连击（从昨天起算）', () => {
    expect(computeStreak(['2026-11-25', '2026-11-24'], now)).toBe(2);
  });

  it('中间缺一天即断，只计最近一段', () => {
    expect(computeStreak(['2026-11-26', '2026-11-24', '2026-11-23'], now)).toBe(1);
  });

  it('从未作答为 0；跨月连续正确', () => {
    expect(computeStreak([], now)).toBe(0);
    expect(computeStreak(['2026-11-01', '2026-10-31', '2026-10-30'], at(2026, 11, 1))).toBe(3);
  });
});

describe('考点状态与得分离散度', () => {
  it('掌握状态分档：未做 / <60% 薄弱 / 60–75% 待关注 / ≥75% 良好', () => {
    expect(subModuleStatus(0, 0)).toBe('unpracticed');
    expect(subModuleStatus(10, 0.59)).toBe('weak');
    expect(subModuleStatus(10, 0.6)).toBe('watch');
    expect(subModuleStatus(10, 0.74)).toBe('watch');
    expect(subModuleStatus(10, 0.75)).toBe('good');
  });

  it('单场得分四舍五入并夹在 0–100', () => {
    expect(sessionScore(0, 0)).toBe(0);
    expect(sessionScore(1, 3)).toBe(33);
    expect(sessionScore(2, 3)).toBe(67);
    expect(sessionScore(5, 5)).toBe(100);
  });
});
