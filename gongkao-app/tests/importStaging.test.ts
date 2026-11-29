/**
 * tests/importStaging.test.ts — 导入暂存区 TTL / 取出即释放（不依赖 Electron）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  peekStaged,
  stageCsvContent,
  stageJsonRows,
  takeStagedCsv,
  takeStagedJson
} from '@main/services/importStaging';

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
});
