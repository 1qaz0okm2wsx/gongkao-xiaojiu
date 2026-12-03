import { describe, expect, it } from 'vitest';
import {
  resolveCustomPracticeCount,
  type CustomPracticeSettings
} from '@renderer/components/practice/CustomPracticeDialog';

const settings: CustomPracticeSettings = {
  mode: 'practice',
  yearRange: 'all',
  regionMode: 'all',
  accuracyMin: 0,
  accuracyMax: 100,
  countMode: 'uniform',
  uniformCount: 15,
  moduleCounts: { verbal: 5, quantitative: 8 }
};

describe('专项练习题量解析', () => {
  it('统一题量模式忽略遗留的按考点题量', () => {
    expect(resolveCustomPracticeCount(settings, 'verbal')).toBe(15);
    expect(resolveCustomPracticeCount(settings, 'quantitative')).toBe(15);
  });

  it('按考点模式使用模块题量，缺失时回退统一题量', () => {
    expect(resolveCustomPracticeCount({ ...settings, countMode: 'byPoint' }, 'verbal')).toBe(5);
    expect(resolveCustomPracticeCount({ ...settings, countMode: 'byPoint' }, 'judgment')).toBe(15);
  });
});