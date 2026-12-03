/**
 * tests/composeStrict.test.ts — 智能组卷预览与开练的 strictCount 同口径。
 *
 * 回归：预览（importSelected=false）曾经跳过 strictCount，界面显示「共 130 题」，
 * 点开始才报「题量不足」。现在两者共用 assertStrictComposeCount。
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));

import { assertStrictComposeCount } from '@main/ipc/handlers/sessionHandlers';

const config = {
  mode: 'module_balance' as const,
  moduleCounts: { verbal: 80, quantitative: 50 },
  strictCount: true
};

describe('组卷题量严格校验', () => {
  it('预览/开练共用：不足时抛中文错误，并带上原因', () => {
    expect(() =>
      assertStrictComposeCount(config, {
        questionIds: Array.from({ length: 120 }, (_, i) => `q${i}`),
        meta: { warnings: ['言语可用 70 题，不足 80 题'] }
      })
    ).toThrow(/题量不足：需要 130 题，当前只能抽取 120 题。原因：言语可用 70 题/);
  });

  it('正好 130 题通过', () => {
    expect(() =>
      assertStrictComposeCount(config, {
        questionIds: Array.from({ length: 130 }, (_, i) => `q${i}`),
        meta: { warnings: [] }
      })
    ).not.toThrow();
  });

  it('未开启 strictCount 时不强制', () => {
    expect(() =>
      assertStrictComposeCount(
        { ...config, strictCount: false },
        { questionIds: [], meta: { warnings: [] } }
      )
    ).not.toThrow();
  });
});
