/**
 * tests/taxonomyService.test.ts — 考点体系自动归类（纯函数，无需数据库）。
 *
 * 这些名称取自粉笔知识点树实录与项目真实题库的常见写法，
 * 用于锁定「建议对齐」的匹配质量：宁可少建议，也不要给错建议。
 */
import { describe, expect, it } from 'vitest';

import {
  buildTaxonomyIndex,
  matchSingle,
  suggestAlignments,
  taxonomyByModule
} from '@main/services/taxonomyService';

describe('buildTaxonomyIndex 扁平化', () => {
  it('索引非空，且每个条目的 path 末端等于 name', () => {
    const index = buildTaxonomyIndex();
    expect(index.length).toBeGreaterThan(100);
    for (const e of index) {
      expect(e.path[e.path.length - 1]).toBe(e.name);
      expect(e.depth).toBe(e.path.length);
    }
  });

  it('六大行测模块都有考点，且能按模块筛选', () => {
    const modules = [
      'political_theory',
      'common_knowledge',
      'verbal',
      'quantitative',
      'judgment',
      'data_analysis'
    ] as const;
    for (const m of modules) {
      const entries = taxonomyByModule(m);
      expect(entries.length).toBeGreaterThan(0);
      for (const e of entries) expect(e.module).toBe(m);
    }
  });

  it('申论题型映射到对应模块', () => {
    expect(taxonomyByModule('shenlun_summary').length).toBeGreaterThan(0);
  });
});

describe('suggestAlignments 建议质量', () => {
  it('完全同名 → exact，置信度 1.0（同模块）', () => {
    const [s] = suggestAlignments([{ subModule: '逻辑填空', module: 'verbal', questionCount: 10 }]);
    expect(s?.reason).toBe('exact');
    expect(s?.confidence).toBe(1);
    expect(s?.suggestedPath).not.toBeNull();
    expect(s?.suggestedPath?.[0]).toBe('言语理解与表达');
  });

  it('名称带修饰词（「逻辑填空专项」）仍能匹配到标准考点', () => {
    const s = matchSingle('逻辑填空专项', 'verbal');
    expect(s.suggestedPath).not.toBeNull();
    expect(s.confidence).toBeGreaterThan(0.5);
  });

  it('带括号补充说明（「逻辑填空（实词）」）能匹配', () => {
    const s = matchSingle('逻辑填空（实词辨析）', 'verbal');
    expect(s.suggestedPath).not.toBeNull();
  });

  it('近似拼写（少一字）→ similar，给出较低置信度', () => {
    const s = matchSingle('片段阅', 'verbal'); // 标准为「片段阅读」
    expect(s.suggestedPath).not.toBeNull();
    expect(s.confidence).toBeGreaterThan(0.3);
    expect(s.confidence).toBeLessThan(1);
  });

  it('完全无关的名称 → none，不硬凑建议', () => {
    const s = matchSingle('完全不存在的神秘知识点xyz', 'verbal');
    expect(s.reason).toBe('none');
    expect(s.suggestedPath).toBeNull();
    expect(s.confidence).toBe(0);
  });

  it('同模块优先：同名考点在多个模块出现时给出同模块的那个', () => {
    const index = buildTaxonomyIndex();
    // 找一个在多个模块都出现的名称（若存在），否则跳过该断言
    const nameCount = new Map<string, Set<string>>();
    for (const e of index) {
      const set = nameCount.get(e.name) ?? new Set<string>();
      set.add(e.module);
      nameCount.set(e.name, set);
    }
    const shared = [...nameCount.entries()].find(([, mods]) => mods.size > 1);
    if (shared !== undefined) {
      const [name, mods] = shared;
      const targetModule = [...mods][0];
      if (targetModule !== undefined) {
        const s = matchSingle(name, targetModule as never);
        expect(s.suggestedModule).toBe(targetModule);
      }
    }
  });

  it('批量建议按「有建议优先 + 置信度 + 题量」排序', () => {
    const list = suggestAlignments([
      { subModule: '完全无关xx', module: 'verbal', questionCount: 100 },
      { subModule: '逻辑填空', module: 'verbal', questionCount: 5 },
      { subModule: '片段阅读', module: 'verbal', questionCount: 50 }
    ]);
    // 有建议的排前面
    expect(list[0]?.suggestedPath).not.toBeNull();
    expect(list[1]?.suggestedPath).not.toBeNull();
    // 无建议的排最后
    expect(list[list.length - 1]?.reason).toBe('none');
    // 同为 exact 时按题量降序：片段阅读 50 应排在逻辑填空 5 前面
    const exactOnes = list.filter((s) => s.reason === 'exact');
    expect(exactOnes[0]?.current).toBe('片段阅读');
  });

  it('空 subModule 被跳过（不产生无意义建议行）', () => {
    const list = suggestAlignments([
      { subModule: '   ', module: 'verbal', questionCount: 3 },
      { subModule: '逻辑填空', module: 'verbal', questionCount: 1 }
    ]);
    expect(list).toHaveLength(1);
    expect(list[0]?.current).toBe('逻辑填空');
  });
});
