/**
 * tests/shenlunParentPrompt.test.ts — 申论「导语母题」识别。
 *
 * 粉笔把「认真阅读给定资料，简要回答下面两题」这类导语也放进 solutions，
 * 用 q2subQuestionIds 指向真正小题。导语没有答案/解析，不是可作答题目；
 * 判定必须同时满足「type=26」且「有非空子题列表」——不能误伤没有子题的真实综合题。
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => process.cwd(),
    getPath: () => '',
    getVersion: () => 'test'
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() }
}));

import { isShenlunParentPrompt } from '@main/services/sourceLibraryService';

const subs = { '9700': [9701, 9702], '3720': [3721, 3722], '9999': [] };

describe('isShenlunParentPrompt', () => {
  it('type=26 且登记了非空子题 → 是导语母题，不应单独成题', () => {
    expect(isShenlunParentPrompt({ id: 9700, type: 26 }, subs)).toBe(true);
    expect(isShenlunParentPrompt({ id: 3720, type: 26 }, subs)).toBe(true);
  });

  it('type=26 但子题列表为空 → 是真实综合题，必须保留', () => {
    expect(isShenlunParentPrompt({ id: 9999, type: 26 }, subs)).toBe(false);
    expect(isShenlunParentPrompt({ id: 123, type: 26 }, subs)).toBe(false);
  });

  it('非 type=26 即使出现在 q2subQuestionIds 里也不按母题处理', () => {
    expect(isShenlunParentPrompt({ id: 9700, type: 21 }, subs)).toBe(false);
  });

  it('数字字符串 type 也能正确识别（源 JSON 兼容）', () => {
    expect(isShenlunParentPrompt({ id: 9700, type: '26' as unknown as number }, subs)).toBe(true);
  });
});
