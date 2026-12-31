import { describe, expect, it } from 'vitest';
import { composePaper, weaknessWeight, type ComposerQuestion } from '@main/services/paperComposer';
import type { ExamModule } from '@shared/types';

function q(
  id: string,
  module: ExamModule,
  subModule: string,
  difficulty: number,
  type: ComposerQuestion['type'] = 'single_choice',
  source = ''
): ComposerQuestion {
  return { id, module, subModule, difficulty, type, source, year: null };
}

/** 构造题池：modules x subs x difficulties */
function buildPool(): ComposerQuestion[] {
  const modules: ExamModule[] = ['verbal', 'quantitative', 'judgment', 'data_analysis'];
  const subs = ['知识点A', '知识点B', '知识点C'];
  const pool: ComposerQuestion[] = [];
  let n = 0;
  for (const m of modules) {
    for (const s of subs) {
      for (let d = 1; d <= 5; d += 1) {
        for (let k = 0; k < 4; k += 1) {
          pool.push(q(`q${n}`, m, s, d));
          n += 1;
        }
      }
    }
  }
  return pool;
}

describe('出题年份过滤', () => {
  it('yearFrom 只保留该年份及以后的题（年份未知的题也被排除）', () => {
    const pool: ComposerQuestion[] = [
      { ...q('old1', 'verbal', '知识点A', 3), year: 2018 },
      { ...q('old2', 'verbal', '知识点B', 3), year: 2020 },
      { ...q('new1', 'verbal', '知识点C', 3), year: 2024 },
      { ...q('none1', 'verbal', '知识点A', 3), year: null },
      { ...q('new2', 'quantitative', '知识点A', 3), year: 2025 }
    ];
    const result = composePaper({
      config: { mode: 'module_balance', moduleCounts: { verbal: 2 }, yearFrom: 2023, seed: 7 },
      pool,
      recentlyUsedIds: []
    });
    expect(result.questionIds).toEqual(['new1']);
    expect(result.meta.warnings.some((w) => w.includes('出题年份'))).toBe(true);
  });

  it('年份筛选后题池为空时给出警告且抽不到题', () => {
    const pool: ComposerQuestion[] = [{ ...q('old1', 'verbal', '知识点A', 3), year: 2018 }];
    const result = composePaper({
      config: { mode: 'module_balance', moduleCounts: { verbal: 5 }, yearFrom: 2023, seed: 7 },
      pool,
      recentlyUsedIds: []
    });
    expect(result.questionIds.length).toBe(0);
    expect(result.meta.warnings.some((w) => w.includes('题池为空'))).toBe(true);
  });

  it('不传 yearFrom 时不过滤（含未知年份题）', () => {
    const pool: ComposerQuestion[] = [
      { ...q('a', 'verbal', '知识点A', 3), year: 2015 },
      { ...q('b', 'verbal', '知识点B', 3), year: null }
    ];
    const result = composePaper({
      config: { mode: 'module_balance', moduleCounts: { verbal: 2 }, seed: 7 },
      pool,
      recentlyUsedIds: []
    });
    expect(result.questionIds.length).toBe(2);
    expect(result.meta.warnings.length).toBe(0);
  });

  it('难度梯度模式同样生效', () => {
    const pool: ComposerQuestion[] = [
      { ...q('old1', 'verbal', '知识点A', 3), year: 2019 },
      { ...q('new1', 'verbal', '知识点B', 3), year: 2025 }
    ];
    const result = composePaper({
      config: {
        mode: 'difficulty_gradient',
        totalQuestions: 1,
        ratio: { easy: 0, medium: 1, hard: 0 },
        modules: ['verbal'],
        yearFrom: 2024,
        seed: 7
      },
      pool,
      recentlyUsedIds: []
    });
    expect(result.questionIds).toEqual(['new1']);
  });
});

describe('模块均衡组卷', () => {
  it('按模块抽取指定数量', () => {
    const result = composePaper({
      config: { mode: 'module_balance', moduleCounts: { verbal: 10, quantitative: 5 }, seed: 1 },
      pool: buildPool(),
      recentlyUsedIds: []
    });
    expect(result.questionIds.length).toBe(15);
    const verbal = result.questionIds.filter((id) => id.startsWith('q')).length; // 全部有效
    expect(verbal).toBe(15);
    expect(result.meta.moduleDistribution['verbal']).toBe(10);
    expect(result.meta.moduleDistribution['quantitative']).toBe(5);
  });

  it('同一 sub_module 不超过该模块题量的 40%（题量充足时）', () => {
    const result = composePaper({
      config: { mode: 'module_balance', moduleCounts: { verbal: 10 }, seed: 2 },
      pool: buildPool(),
      recentlyUsedIds: []
    });
    expect(result.questionIds.length).toBe(10);
    // cap = ceil(10*0.4) = 4；题池每个知识点有 20 题，不应触发上限警告
    expect(result.meta.warnings.length).toBe(0);
  });

  it('题量不足时给出警告且不静默多抽', () => {
    const tinyPool = [q('a', 'verbal', 'S1', 3), q('b', 'verbal', 'S2', 3)];
    const result = composePaper({
      config: { mode: 'module_balance', moduleCounts: { verbal: 5 }, seed: 3 },
      pool: tinyPool,
      recentlyUsedIds: []
    });
    expect(result.questionIds.length).toBe(2);
    expect(result.meta.warnings.some((w) => w.includes('不足'))).toBe(true);
  });

  it('相同参数与种子输出一致', () => {
    const config = { mode: 'module_balance' as const, moduleCounts: { verbal: 8 }, seed: 42 };
    const r1 = composePaper({ config, pool: buildPool(), recentlyUsedIds: [] });
    const r2 = composePaper({ config, pool: buildPool(), recentlyUsedIds: [] });
    expect(r1.questionIds).toEqual(r2.questionIds);
  });
});

describe('难度梯度组卷', () => {
  it('按 3:5:2 比例抽取（总 10 题）', () => {
    const result = composePaper({
      config: {
        mode: 'difficulty_gradient',
        totalQuestions: 10,
        ratio: { easy: 3, medium: 5, hard: 2 },
        seed: 11
      },
      pool: buildPool(),
      recentlyUsedIds: []
    });
    expect(result.questionIds.length).toBe(10);
    const bands = { easy: 0, medium: 0, hard: 0 };
    for (const id of result.questionIds) {
      const d = Number.parseInt(id.slice(1), 10);
      // buildPool 中 q 编号连续生成，difficulty 无法直接反推；改用 meta 分布校验
      void d;
    }
    expect(bands).toBeDefined();
    const diff = result.meta.difficultyDistribution;
    expect(diff['easy']).toBe(3);
    expect(diff['medium']).toBe(5);
    expect(diff['hard']).toBe(2);
  });

  it('某档不足时警告并从其余档补齐', () => {
    const pool = [
      q('e1', 'verbal', 'S1', 1),
      q('e2', 'verbal', 'S1', 2),
      q('m1', 'verbal', 'S2', 3)
    ];
    const result = composePaper({
      config: {
        mode: 'difficulty_gradient',
        totalQuestions: 4,
        ratio: { easy: 1, medium: 1, hard: 1 },
        seed: 5
      },
      pool,
      recentlyUsedIds: []
    });
    expect(result.questionIds.length).toBe(3); // 只有 3 题可用
    expect(result.meta.warnings.some((w) => w.includes('难'))).toBe(true);
  });
});

describe('弱项强化组卷', () => {
  it('weaknessWeight 公式与下限', () => {
    expect(weaknessWeight(0.5)).toBe(1);
    expect(weaknessWeight(0.1)).toBeCloseTo(1.4, 10);
    expect(weaknessWeight(0.9)).toBeCloseTo(0.6, 10);
    expect(weaknessWeight(1.2)).toBeCloseTo(0.3, 10); // 1 - (1.2 - 0.5)
    expect(weaknessWeight(1.5)).toBe(0.1); // 下限 0.1
  });

  it('正确率低的模块被抽中更多', () => {
    // verbal 正确率 0.2（弱），quantitative 正确率 0.9（强）
    let verbalPicks = 0;
    const pool = buildPool();
    for (let seed = 0; seed < 30; seed += 1) {
      const result = composePaper({
        config: {
          mode: 'weakness',
          totalQuestions: 20,
          weaknesses: [
            { module: 'verbal', accuracy: 0.2, avgTimeSeconds: 60 },
            { module: 'quantitative', accuracy: 0.9, avgTimeSeconds: 60 }
          ],
          seed
        },
        pool,
        recentlyUsedIds: []
      });
      for (const id of result.questionIds) {
        // buildPool 生成顺序：verbal 在最前（q0~q119 中 verbal 占前 1/4）
        if (Number.parseInt(id.slice(1), 10) < 60) verbalPicks += 1;
      }
    }
    // 弱项权重 1.3 vs 强项 0.6，verbal 期望占比 > 2/3
    expect(verbalPicks).toBeGreaterThan(30 * 20 * 0.55);
  });

  it('样本量不足的模块被降权（answered < 5），并给出 warning', () => {
    // verbal 正确率 0.2（弱）但样本仅 1 题（噪声大），quantitative 正确率 0.9 样本充足
    let verbalPicks = 0;
    let warningSeen = false;
    const pool = buildPool();
    for (let seed = 0; seed < 30; seed += 1) {
      const result = composePaper({
        config: {
          mode: 'weakness',
          totalQuestions: 20,
          weaknesses: [
            { module: 'verbal', accuracy: 0.2, avgTimeSeconds: 60, answered: 1 },
            { module: 'quantitative', accuracy: 0.9, avgTimeSeconds: 60, answered: 100 }
          ],
          seed
        },
        pool,
        recentlyUsedIds: []
      });
      warningSeen ||= result.meta.warnings.some((w) => w.includes('样本不足'));
      for (const id of result.questionIds) {
        if (Number.parseInt(id.slice(1), 10) < 60) verbalPicks += 1;
      }
    }
    expect(warningSeen).toBe(true);
    // 降权后 verbal 权重 ≈ 1.3 × (1/5) = 0.26，低于强项 0.6，不应再占压倒性多数
    expect(verbalPicks).toBeLessThan(30 * 20 * 0.55);
  });
});

describe('错题变式组卷', () => {
  it('优先同 module + sub_module，且排除原错题', () => {
    const pool = [
      q('wrong1', 'verbal', 'S1', 3),
      q('v-s1-1', 'verbal', 'S1', 3),
      q('v-s1-2', 'verbal', 'S1', 4),
      q('v-s2-1', 'verbal', 'S2', 3),
      q('n-1', 'quantitative', 'S1', 3)
    ];
    const result = composePaper({
      config: { mode: 'wrong_variation', totalQuestions: 2, wrongQuestionIds: ['wrong1'], seed: 7 },
      pool,
      recentlyUsedIds: []
    });
    expect(result.questionIds.length).toBe(2);
    expect(result.questionIds).not.toContain('wrong1');
    // 同 sub_module（S1）的两题都应入选
    expect(result.questionIds).toContain('v-s1-1');
    expect(result.questionIds).toContain('v-s1-2');
  });

  it('错题种子不受避重窗口影响（最近作答的错题仍能生成变式）', () => {
    const pool = [
      q('wrong1', 'verbal', 'S1', 3),
      q('v-s1-1', 'verbal', 'S1', 3),
      q('v-s1-2', 'verbal', 'S1', 4),
      q('v-s2-1', 'verbal', 'S2', 3)
    ];
    const result = composePaper({
      config: {
        mode: 'wrong_variation',
        totalQuestions: 2,
        wrongQuestionIds: ['wrong1'],
        seed: 7,
        includeOriginal: true
      },
      pool,
      // 错题本身必然是最近做过的题；旧实现会先把 wrong1 过滤掉，导致整卷为空
      recentlyUsedIds: ['wrong1']
    });
    expect(result.questionIds).toContain('wrong1');
    expect(result.questionIds.length).toBe(2);
  });

  it('无错题记录时返回空并警告', () => {
    const result = composePaper({
      config: { mode: 'wrong_variation', totalQuestions: 5, wrongQuestionIds: [], seed: 1 },
      pool: buildPool(),
      recentlyUsedIds: []
    });
    expect(result.questionIds.length).toBe(0);
    expect(result.meta.warnings.length).toBeGreaterThan(0);
  });

  it('混合模式（includeOriginal）：原错题前置混入，变式题填充剩余名额', () => {
    const pool = [
      q('wrong1', 'verbal', 'S1', 3),
      q('v-s1-1', 'verbal', 'S1', 3),
      q('v-s1-2', 'verbal', 'S1', 4),
      q('v-s2-1', 'verbal', 'S2', 3),
      q('n-1', 'quantitative', 'S1', 3)
    ];
    const result = composePaper({
      config: { mode: 'wrong_variation', totalQuestions: 3, wrongQuestionIds: ['wrong1'], seed: 7, includeOriginal: true },
      pool,
      recentlyUsedIds: []
    });
    // 原错题重做混入 + 变式题补足，总数守恒
    expect(result.questionIds).toContain('wrong1');
    expect(result.questionIds.length).toBe(3);
    // 其余名额为变式题（不含非相关模块题——变式从同知识点/同模块优先）
    const variants = result.questionIds.filter((id) => id !== 'wrong1');
    expect(variants.length).toBe(2);
    expect(variants.every((id) => id.startsWith('v-'))).toBe(true);
  });

  it('混合模式：原错题数超过目标时截断为全卷重做', () => {
    const pool = [
      q('w1', 'verbal', 'S1', 3),
      q('w2', 'verbal', 'S1', 3),
      q('w3', 'verbal', 'S2', 3),
      q('v-1', 'verbal', 'S1', 3)
    ];
    const result = composePaper({
      config: { mode: 'wrong_variation', totalQuestions: 2, wrongQuestionIds: ['w1', 'w2', 'w3'], seed: 3, includeOriginal: true },
      pool,
      recentlyUsedIds: []
    });
    expect(result.questionIds.length).toBe(2);
    expect(result.questionIds.every((id) => ['w1', 'w2', 'w3'].includes(id))).toBe(true);
  });
});

describe('真题卷组卷', () => {
  it('按模块配置抽取并警告不足（byModule 优先于 byType）', () => {
    const pool = [
      q('p1', 'verbal', 'S1', 3, 'single_choice', '2023 国考'),
      q('p2', 'verbal', 'S2', 3, 'single_choice', '2023 国考'),
      q('p3', 'judgment', 'S1', 3, 'single_choice', '2023 国考'),
      // 干扰项：不同来源，不应被抽中
      q('p4', 'verbal', 'S1', 3, 'single_choice', '2024 国考')
    ];
    const result = composePaper({
      config: {
        mode: 'real_paper',
        source: '2023 国考',
        byType: { single_choice: 10 }, // byModule 存在时被忽略
        byModule: [
          { module: 'verbal', count: 2 },
          { module: 'judgment', count: 5 } // 仅 1 题，触发警告
        ],
        seed: 3
      },
      pool,
      recentlyUsedIds: []
    });
    expect([...result.questionIds].sort()).toEqual(['p1', 'p2', 'p3']);
    expect(result.questionIds).not.toContain('p4');
    expect(result.meta.warnings.some((w) => w.includes('judgment') && w.includes('仅有 1 题'))).toBe(true);
  });

  it('整卷抽取', () => {
    const pool = [
      q('p1', 'verbal', 'S1', 3, 'single_choice', '2023 国考 副省级'),
      q('p2', 'judgment', 'S1', 3, 'single_choice', '2023 国考 副省级'),
      q('p3', 'verbal', 'S2', 3, 'single_choice', '2024 国考 副省级')
    ];
    const result = composePaper({
      config: { mode: 'real_paper', source: '2023 国考 副省级', seed: 1 },
      pool,
      recentlyUsedIds: []
    });
    expect(result.questionIds.length).toBe(2);
    expect(result.questionIds).not.toContain('p3');
  });

  it('按题型配置抽取并警告不足', () => {
    const pool = [
      q('p1', 'verbal', 'S1', 3, 'single_choice', '2023 国考'),
      q('p2', 'judgment', 'S1', 3, 'single_choice', '2023 国考')
    ];
    const result = composePaper({
      config: {
        mode: 'real_paper',
        source: '2023 国考',
        byType: { single_choice: 5, essay: 1 },
        seed: 1
      },
      pool,
      recentlyUsedIds: []
    });
    expect(result.questionIds.length).toBe(2);
    expect(result.meta.warnings.length).toBeGreaterThan(0);
  });

  it('整卷抽取可按卷面模块顺序分节（政治→常识→言语→数量→判断→资料）', () => {
    const pool = [
      q('d1', 'data_analysis', 'S1', 3, 'single_choice', '2024 省考'),
      q('j1', 'judgment', 'S1', 3, 'single_choice', '2024 省考'),
      q('v1', 'verbal', 'S1', 3, 'single_choice', '2024 省考'),
      q('p1', 'political_theory', 'S1', 3, 'single_choice', '2024 省考'),
      q('k1', 'common_knowledge', 'S1', 3, 'single_choice', '2024 省考'),
      q('q1', 'quantitative', 'S1', 3, 'single_choice', '2024 省考')
    ];
    const result = composePaper({
      config: { mode: 'real_paper', source: '2024 省考', order: 'module', seed: 9 },
      pool,
      recentlyUsedIds: []
    });
    const moduleOf: Record<string, string> = {
      d1: 'data_analysis',
      j1: 'judgment',
      v1: 'verbal',
      p1: 'political_theory',
      k1: 'common_knowledge',
      q1: 'quantitative'
    };
    const ranks: Record<string, number> = {
      political_theory: 0,
      common_knowledge: 1,
      verbal: 2,
      quantitative: 3,
      judgment: 4,
      data_analysis: 5
    };
    const got = result.questionIds.map((id) => ranks[moduleOf[id] ?? ''] ?? 99);
    expect(got).toEqual([...got].sort((a, b) => a - b));
    expect(result.questionIds.length).toBe(6);
  });
});

describe('避重', () => {
  it('recentlyUsedIds 中的题目不参与组卷', () => {
    const pool = [q('a', 'verbal', 'S1', 3), q('b', 'verbal', 'S2', 3)];
    const result = composePaper({
      config: { mode: 'module_balance', moduleCounts: { verbal: 5 }, seed: 1 },
      pool,
      recentlyUsedIds: ['a']
    });
    expect(result.questionIds).toEqual(['b']);
  });
});

describe('模式 6：单考点专项组卷', () => {
  it('只从指定模块 + 知识点内抽题，题量按配置截断', () => {
    const pool = [
      q('a1', 'verbal', '中心理解', 3),
      q('a2', 'verbal', '中心理解', 4),
      q('a3', 'verbal', '中心理解', 2),
      q('b1', 'verbal', '细节判断', 3),
      q('c1', 'judgment', '中心理解', 3)
    ];
    const result = composePaper({
      config: { mode: 'sub_module', module: 'verbal', subModule: '中心理解', totalQuestions: 2, seed: 3 },
      pool,
      recentlyUsedIds: []
    });
    expect(result.questionIds.length).toBe(2);
    // 只含该考点：别的知识点/别的模块的同名知识点都不能混进来
    expect(result.questionIds.every((id) => id.startsWith('a'))).toBe(true);
    expect(result.meta.warnings).toEqual([]);
  });

  it('考点题量不足时按实际题量出卷并给出 warning', () => {
    const pool = [q('a1', 'verbal', '中心理解', 3), q('b1', 'verbal', '细节判断', 3)];
    const result = composePaper({
      config: { mode: 'sub_module', module: 'verbal', subModule: '中心理解', totalQuestions: 10, seed: 3 },
      pool,
      recentlyUsedIds: []
    });
    expect(result.questionIds).toEqual(['a1']);
    expect(result.meta.warnings.some((w) => w.includes('题量不足'))).toBe(true);
  });

  it('考点无题时返回空结果并说明原因（不静默）', () => {
    const pool = [q('a1', 'verbal', '中心理解', 3)];
    const result = composePaper({
      config: { mode: 'sub_module', module: 'quantitative', subModule: '工程问题', totalQuestions: 5, seed: 1 },
      pool,
      recentlyUsedIds: []
    });
    expect(result.questionIds).toEqual([]);
    expect(result.meta.warnings.some((w) => w.includes('没有可用题目'))).toBe(true);
  });

  it('相同 seed 复现相同考点抽题结果', () => {
    const pool = Array.from({ length: 12 }, (_, i) => q(`s${i}`, 'judgment', '图形推理', 3));
    const cfg = { mode: 'sub_module' as const, module: 'judgment' as const, subModule: '图形推理', totalQuestions: 5, seed: 42 };
    const a = composePaper({ config: cfg, pool, recentlyUsedIds: [] });
    const b = composePaper({ config: cfg, pool, recentlyUsedIds: [] });
    expect(a.questionIds).toEqual(b.questionIds);
    expect(a.questionIds.length).toBe(5);
  });

  it('空知识点（未分类）也能按考点组卷', () => {
    const pool = [q('u1', 'verbal', '', 3), q('u2', 'verbal', '', 2), q('x1', 'verbal', '中心理解', 3)];
    const result = composePaper({
      config: { mode: 'sub_module', module: 'verbal', subModule: '', totalQuestions: 5, seed: 9 },
      pool,
      recentlyUsedIds: []
    });
    expect(result.questionIds.sort()).toEqual(['u1', 'u2']);
  });
});

describe('F-5 subModuleCounts 模块内子模块目标题量', () => {
  it('按目标题量精确分配（复现审计 6 题 S1=2/S2=4，旧实现按 40% 上限轮转得 3/3）', () => {
    const pool = [
      ...Array.from({ length: 10 }, (_, i) => q(`s1-${i}`, 'verbal', 'S1', 3)),
      ...Array.from({ length: 10 }, (_, i) => q(`s2-${i}`, 'verbal', 'S2', 3))
    ];
    const result = composePaper({
      config: {
        mode: 'module_balance',
        moduleCounts: { verbal: 6 },
        subModuleCounts: { verbal: { S1: 2, S2: 4 } },
        seed: 42
      },
      pool,
      recentlyUsedIds: []
    });
    const ids = result.questionIds;
    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(6);
    const s1 = ids.filter((id) => id.startsWith('s1-')).length;
    const s2 = ids.filter((id) => id.startsWith('s2-')).length;
    expect({ s1, s2 }).toEqual({ s1: 2, s2: 4 });
    expect(result.meta.warnings).toEqual([]);
  });

  it('子模块题量不足时用模块级抽题补齐并明确 warning', () => {
    const pool = [
      q('s1-0', 'verbal', 'S1', 3),
      ...Array.from({ length: 10 }, (_, i) => q(`s2-${i}`, 'verbal', 'S2', 3))
    ];
    const result = composePaper({
      config: {
        mode: 'module_balance',
        moduleCounts: { verbal: 6 },
        subModuleCounts: { verbal: { S1: 2, S2: 4 } },
        seed: 42
      },
      pool,
      recentlyUsedIds: []
    });
    expect(result.questionIds).toHaveLength(6);
    const s1 = result.questionIds.filter((id) => id.startsWith('s1-')).length;
    const s2 = result.questionIds.filter((id) => id.startsWith('s2-')).length;
    expect({ s1, s2 }).toEqual({ s1: 1, s2: 5 });
    expect(result.meta.warnings.some((w) => w.includes('子模块「S1」题量不足'))).toBe(true);
    expect(result.meta.warnings.some((w) => w.includes('已用模块级抽题补齐 1 题'))).toBe(true);
  });

  it('宽口径映射与源 JSON 组卷一致（DB 里的细粒度知识点名也能命中选词填空/片段阅读目标）', () => {
    const pool = [
      ...Array.from({ length: 3 }, (_, i) => q(`c-${i}`, 'verbal', '实词填空', 3)),
      ...Array.from({ length: 3 }, (_, i) => q(`d-${i}`, 'verbal', '成语填空', 3)),
      ...Array.from({ length: 4 }, (_, i) => q(`z-${i}`, 'verbal', '主旨概括', 3))
    ];
    const result = composePaper({
      config: {
        mode: 'module_balance',
        moduleCounts: { verbal: 4 },
        subModuleCounts: { verbal: { 选词填空: 2, 片段阅读: 2 } },
        seed: 7
      },
      pool,
      recentlyUsedIds: []
    });
    expect(result.questionIds).toHaveLength(4);
    const xuanci = result.questionIds.filter((id) => id.startsWith('c-') || id.startsWith('d-')).length;
    const pianduan = result.questionIds.filter((id) => id.startsWith('z-')).length;
    expect({ xuanci, pianduan }).toEqual({ xuanci: 2, pianduan: 2 });
  });

  it('子模块目标之和大于模块题量时不超过模块目标题量', () => {
    const pool = [
      ...Array.from({ length: 5 }, (_, i) => q(`s1-${i}`, 'verbal', 'S1', 3)),
      ...Array.from({ length: 5 }, (_, i) => q(`s2-${i}`, 'verbal', 'S2', 3))
    ];
    const result = composePaper({
      config: {
        mode: 'module_balance',
        moduleCounts: { verbal: 4 },
        subModuleCounts: { verbal: { S1: 3, S2: 3 } },
        seed: 1
      },
      pool,
      recentlyUsedIds: []
    });
    expect(result.questionIds).toHaveLength(4);
    expect(result.questionIds.filter((id) => id.startsWith('s1-')).length).toBe(3);
  });
});
