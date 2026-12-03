/**
 * tests/importStaging.test.ts — 导入暂存区 TTL / 取出即释放 / 容量与内存预算（不依赖 Electron）。
 *
 * 容量部分锁死真实行为（最多 3 份，第 4 份淘汰最旧）——曾怀疑 MAX_STAGED=3 实际只能存 2 份。
 * bytes 不再只用源文件大小：含大段 base64/长文本时按 UTF-16 内存估算。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  peekStaged,
  stageCsvContent,
  stageJsonRows,
  takeStagedCsv,
  takeStagedJson
} from '@main/services/importStaging';
import type { QuestionImportDto } from '@shared/types';

function row(stem: string): QuestionImportDto {
  return {
    type: 'single_choice',
    stem,
    options: { A: '甲', B: '乙', C: '丙', D: '丁' },
    correctAnswer: ['A'],
    explanation: '解析',
    module: 'verbal',
    subModule: '逻辑填空',
    difficulty: 3,
    source: '暂存测试',
    year: 2025,
    cognitiveLevel: 'understand',
    material: undefined,
    groupId: undefined,
    tags: []
  };
}

describe('导入暂存区', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('读取时执行 30 分钟 TTL，过期后 peek/take 都返回 null', () => {
    const token = stageJsonRows([], '过期.json');
    expect(peekStaged(token)).not.toBeNull();
    vi.advanceTimersByTime(30 * 60 * 1000 + 1);
    expect(peekStaged(token)).toBeNull();
    expect(takeStagedJson(token)).toBeNull();
  });

  it('take 取出即释放，第二次取不到', () => {
    const token = stageCsvContent('a,b\n1,2', '测试.csv');
    expect(takeStagedCsv(token)).toBe('a,b\n1,2');
    expect(takeStagedCsv(token)).toBeNull();
    expect(peekStaged(token)).toBeNull();
  });

  it('最多保留 3 份，第 4 份淘汰最旧', () => {
    const tokens = [1, 2, 3, 4].map((n) => stageJsonRows([row(`题 ${n}`)], `f${n}.json`));
    expect(peekStaged(tokens[0] as string)).toBeNull();
    expect(peekStaged(tokens[1] as string)).not.toBeNull();
    expect(peekStaged(tokens[2] as string)).not.toBeNull();
    expect(peekStaged(tokens[3] as string)).not.toBeNull();
  });

  it('bytes 取文件大小与 UTF-16 估算的较大值（base64 图片不低估）', () => {
    const big = 'x'.repeat(5000);
    const token = stageJsonRows([row(big)], 'big.json', 10);
    const staged = peekStaged(token);
    expect(staged?.bytes).toBeGreaterThanOrEqual(5000 * 2);
  });

  it('CSV 暂存同样受 3 份上限约束', () => {
    const tokens = [1, 2, 3, 4].map((n) => stageCsvContent(`a,b\n${n},x`, `f${n}.csv`, 10));
    expect(peekStaged(tokens[0] as string)).toBeNull();
    expect(peekStaged(tokens[3] as string)).not.toBeNull();
  });
});
