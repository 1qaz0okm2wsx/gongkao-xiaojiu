/**
 * tests/renderer/textDiff.test.ts — 行级 LCS diff 纯函数单测：
 * 全同/新增/删除/修改段/空文本边界、统计正确性。
 */
import { describe, expect, it } from 'vitest';
import { diffLines, diffStats } from '@renderer/lib/textDiff';

describe('diffLines（行级 LCS diff）', () => {
  it('完全相同文本全部 same', () => {
    const lines = diffLines('第一段\n第二段', '第一段\n第二段');
    expect(lines).toEqual([
      { type: 'same', text: '第一段' },
      { type: 'same', text: '第二段' }
    ]);
  });

  it('纯新增段落标 add', () => {
    const lines = diffLines('开头\n结尾', '开头\n新增段\n结尾');
    expect(lines).toEqual([
      { type: 'same', text: '开头' },
      { type: 'add', text: '新增段' },
      { type: 'same', text: '结尾' }
    ]);
  });

  it('纯删除段落标 del', () => {
    const lines = diffLines('开头\n废话段\n结尾', '开头\n结尾');
    expect(lines).toEqual([
      { type: 'same', text: '开头' },
      { type: 'del', text: '废话段' },
      { type: 'same', text: '结尾' }
    ]);
  });

  it('修改段呈现为相邻 del+add', () => {
    const lines = diffLines('旧观点', '新观点');
    expect(lines).toEqual([
      { type: 'del', text: '旧观点' },
      { type: 'add', text: '新观点' }
    ]);
  });

  it('混合修改：保序输出，未改段落保持 same', () => {
    const lines = diffLines('A\nB旧\nC\nD', 'A\nB新\nC\nE');
    const same = lines.filter((l) => l.type === 'same').map((l) => l.text);
    expect(same).toEqual(['A', 'C']);
    expect(lines.some((l) => l.type === 'del' && l.text === 'B旧')).toBe(true);
    expect(lines.some((l) => l.type === 'add' && l.text === 'B新')).toBe(true);
    expect(lines.some((l) => l.type === 'del' && l.text === 'D')).toBe(true);
    expect(lines.some((l) => l.type === 'add' && l.text === 'E')).toBe(true);
  });

  it('空文本边界：旧空全 add、新空全 del、双空为空序列', () => {
    expect(diffLines('', '甲\n乙')).toEqual([
      { type: 'add', text: '甲' },
      { type: 'add', text: '乙' }
    ]);
    expect(diffLines('甲\n乙', '')).toEqual([
      { type: 'del', text: '甲' },
      { type: 'del', text: '乙' }
    ]);
    expect(diffLines('', '')).toEqual([]);
  });

  it('diffStats 计数正确', () => {
    const lines = diffLines('A\nB旧\nC\nD', 'A\nB新\nC\nE');
    expect(diffStats(lines)).toEqual({ added: 2, removed: 2 });
    expect(diffStats(diffLines('', ''))).toEqual({ added: 0, removed: 0 });
  });
});
