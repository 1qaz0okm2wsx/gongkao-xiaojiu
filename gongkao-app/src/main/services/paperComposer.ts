/**
 * services/paperComposer.ts — 智能组卷引擎（提示词 5）。
 *
 * 纯函数实现：输入题目池 + 约束，输出题目 id 列表；不依赖 UI、不依赖数据库。
 * 所有随机逻辑走 mulberry32 种子随机，保证“相同参数 + 相同种子 => 相同结果”。
 * 约束无法完全满足时返回 warnings 数组，绝不静默降级。
 */
import {
  MAX_SUB_MODULE_RATIO,
  DEFAULT_SECONDS_PER_QUESTION,
  MIN_WEAKNESS_WEIGHT,
  WEAK_MIN_SAMPLE
} from '@shared/constants';
import type {
  ComposeConfig,
  ComposeResult,
  ExamModule,
  QuestionType,
  DifficultyRatio
} from '@shared/types';
import { PAPER_MODULE_ORDER } from '@shared/types';
import { mulberry32, seededShuffle, weightedShuffle, type Rng } from './random';
import { broadSubModule } from './subModuleMap';

/** 组卷引擎眼中的题目（题目池条目，由 handler 从数据库投影） */
export interface ComposerQuestion {
  id: string;
  type: QuestionType;
  module: ExamModule;
  subModule: string;
  difficulty: number;
  source: string;
  year: number | null;
  /** 图片题（图片与题型正交） */
  hasImages?: boolean | undefined;
  /** 地区（国考 / 重庆 / 深圳…） */
  region?: string | undefined;
}

export interface ComposeInput {
  config: ComposeConfig;
  pool: readonly ComposerQuestion[];
  /** 避重：过去 N 天内已在练习中出现过的题目 id */
  recentlyUsedIds: readonly string[];
  /** 各模块平均用时（秒），用于 totalTimeEstimate；缺省 60s */
  avgTimeByModule?: Readonly<Record<string, number>> | undefined;
}

/** 难度分档：1–2 易，3 中，4–5 难 */
function difficultyBand(difficulty: number): 'easy' | 'medium' | 'hard' {
  if (difficulty <= 2) return 'easy';
  if (difficulty === 3) return 'medium';
  return 'hard';
}

/** 从池中筛出未被排除的题目 */
function filterExcluded(pool: readonly ComposerQuestion[], excluded: ReadonlySet<string>): ComposerQuestion[] {
  return pool.filter((q) => !excluded.has(q.id));
}

/**
 * 出题年份过滤（对标粉笔「不限 / 近N年」）：只保留 year >= yearFrom 的题。
 * 年份未知的题在启用筛选时被排除（无法确认年份不入选，宁缺勿滥）；筛空时给出 warning 而非静默。
 */
function filterByYear(
  pool: readonly ComposerQuestion[],
  yearFrom: number | undefined,
  warnings: string[]
): readonly ComposerQuestion[] {
  if (yearFrom === undefined) return pool;
  const filtered = pool.filter((q) => q.year !== null && q.year >= yearFrom);
  if (filtered.length === 0) {
    warnings.push(`出题年份筛选后题池为空（${yearFrom} 年及以后无题），本次组卷将抽不到题目`);
  } else if (filtered.length < pool.length) {
    warnings.push(`已按出题年份过滤：${yearFrom} 年及以后的题 ${filtered.length} 道（原题池 ${pool.length} 道）`);
  }
  return filtered;
}

/** 智能组卷年份权重：近 10 年优先，越近权重越高；10 年前降为 1。 */
function recencyWeight(year: number | null): number {
  if (year === null || !Number.isFinite(year)) return 1;
  const age = Math.max(0, new Date().getFullYear() - year);
  return age <= 10 ? 12 - age : 1;
}

function computeExcluded(input: ComposeInput): ReadonlySet<string> {
  const days =
    input.config.excludeRecentDays !== undefined ? input.config.excludeRecentDays : undefined;
  // excludeRecentDays = 0 表示不避重；未配置时由 handler 决定默认窗口并填入 recentlyUsedIds
  if (days === 0) return new Set<string>();
  return new Set(input.recentlyUsedIds);
}

function estimateTime(
  picked: readonly ComposerQuestion[],
  avgTimeByModule: Readonly<Record<string, number>> | undefined
): number {
  return picked.reduce((sum, q) => {
    const avg = avgTimeByModule?.[q.module];
    return sum + (avg !== undefined && avg > 0 ? avg : DEFAULT_SECONDS_PER_QUESTION);
  }, 0);
}

function distributeMeta(picked: readonly ComposerQuestion[]): Pick<
  ComposeResult['meta'],
  'moduleDistribution' | 'difficultyDistribution'
> {
  const moduleDistribution: Record<string, number> = {};
  const difficultyDistribution: Record<string, number> = {};
  for (const q of picked) {
    moduleDistribution[q.module] = (moduleDistribution[q.module] ?? 0) + 1;
    const band = difficultyBand(q.difficulty);
    difficultyDistribution[band] = (difficultyDistribution[band] ?? 0) + 1;
  }
  return { moduleDistribution, difficultyDistribution };
}

/* ====================== 模式 1：模块均衡组卷 ====================== */

function composeModuleBalance(
  pool: readonly ComposerQuestion[],
  moduleCounts: Record<string, number>,
  subModuleCounts: Record<string, Record<string, number>> | undefined,
  rng: Rng,
  warnings: string[]
): ComposerQuestion[] {
  const picked: ComposerQuestion[] = [];
  for (const [module, countStr] of Object.entries(moduleCounts)) {
    const count = Math.floor(Number(countStr));
    if (!Number.isFinite(count) || count <= 0) continue;
    const modulePool = weightedShuffle(
      pool.filter((q) => q.module === module),
      (q) => recencyWeight(q.year),
      rng
    );
    if (modulePool.length === 0) {
      warnings.push(`模块 ${module} 题库为空，无法抽取 ${count} 题`);
      continue;
    }
    if (modulePool.length < count) {
      warnings.push(`模块 ${module} 题量不足：需要 ${count} 题，仅能提供 ${modulePool.length} 题`);
    }

    // F-5：显式配置了模块内子模块目标时，与源 JSON 组卷路径（selectSourceBySubModules）同口径：
    // 先按目标逐个子模块抽（精确名或宽口径映射命中），不足部分再用模块级抽题补齐并给出 warning。
    const target = Math.min(count, modulePool.length);
    const subTargets = subModuleCounts?.[module];
    const subTargetEntries = Object.entries(subTargets ?? {})
      .map(([name, value]) => [name, Math.floor(Number(value))] as const)
      .filter(([, want]) => Number.isFinite(want) && want > 0);
    if (subTargetEntries.length > 0) {
      const usedInModule = new Set<string>();
      const takenInModule = (): number => picked.filter((q) => q.module === module).length;
      for (const [name, want] of subTargetEntries) {
        if (takenInModule() >= target) break;
        const subPool = seededShuffle(
          modulePool.filter((q) => {
            if (usedInModule.has(q.id)) return false;
            return (
              q.subModule === name || broadSubModule(module as ExamModule, q.subModule) === name
            );
          }),
          rng
        );
        const need = Math.min(want, target - takenInModule(), subPool.length);
        let got = 0;
        for (const q of subPool) {
          if (got >= need) break;
          if (usedInModule.has(q.id)) continue;
          usedInModule.add(q.id);
          picked.push(q);
          got += 1;
        }
        if (got < want) {
          warnings.push(
            `模块 ${module} 的子模块「${name}」题量不足：需要 ${want} 题，仅能提供 ${got} 题`
          );
        }
      }
      const missing = target - takenInModule();
      if (missing > 0) {
        const rest = seededShuffle(
          modulePool.filter((q) => !usedInModule.has(q.id)),
          rng
        );
        const fill = Math.min(missing, rest.length);
        for (let i = 0; i < fill; i += 1) {
          const q = rest[i];
          if (q !== undefined) picked.push(q);
        }
        if (fill > 0) {
          warnings.push(
            `部分子模块题目不足，已用模块级抽题补齐 ${fill} 题；${module} 的子模块分布可能偏离目标`
          );
        }
      }
      continue;
    }

    // 未配置子模块目标：按 sub_module 分组，轮转抽取以尽量均匀；同一 sub_module 不超过该模块题量的 40%
    const cap = Math.max(1, Math.ceil(target * MAX_SUB_MODULE_RATIO));
    const groups = new Map<string, ComposerQuestion[]>();
    for (const q of modulePool) {
      const key = q.subModule === '' ? '(未分类)' : q.subModule;
      const list = groups.get(key);
      if (list !== undefined) list.push(q);
      else groups.set(key, [q]);
    }
    const groupKeys = seededShuffle([...groups.keys()], rng);
    const takenByGroup = new Map<string, number>();
    const groupLists = new Map<string, ComposerQuestion[]>();
    for (const key of groupKeys) {
      const list = groups.get(key);
      if (list !== undefined) groupLists.set(key, seededShuffle(list, rng));
    }

    let capExceeded = false;
    let progress = true;
    while (countIn(picked, module) < target) {
      progress = false;
      let blockedByCap = false;
      for (const key of groupKeys) {
        if (countIn(picked, module) >= target) break;
        const list = groupLists.get(key);
        const taken = takenByGroup.get(key) ?? 0;
        if (list === undefined || taken >= list.length) continue;
        if (taken >= cap && !capExceeded) {
          // 该组已达 40% 上限：仅当其他组都取尽时才允许超出（并给出警告）
          const otherAvailable = groupKeys.some((k) => {
            if (k === key) return false;
            const l = groupLists.get(k);
            const t = takenByGroup.get(k) ?? 0;
            return l !== undefined && t < l.length;
          });
          if (otherAvailable) {
            blockedByCap = true;
            continue;
          }
          capExceeded = true;
          warnings.push(
            `模块 ${module} 的知识点“${key}”题量占比超过 40% 上限（其他知识点题目不足）`
          );
        }
        const next = list[taken];
        if (next !== undefined) {
          picked.push(next);
          takenByGroup.set(key, taken + 1);
          progress = true;
        }
      }
      if (!progress) {
        // 多个知识点同时达到软上限时，上面的 otherAvailable 对每个组都为 true，
        // 循环看起来「无进展」并提前结束，最终静默少题。此时必须突破软上限继续取。
        if (blockedByCap && !capExceeded) {
          capExceeded = true;
          warnings.push(
            `模块 ${module} 的多个知识点均达到 40% 上限，已突破上限以保证题量`
          );
          continue;
        }
        break; // 无题可取，防御死循环
      }
    }
  }
  return picked;
}

function countIn(picked: readonly ComposerQuestion[], module: string): number {
  let n = 0;
  for (const q of picked) {
    if (q.module === module) n += 1;
  }
  return n;
}

/* ====================== 模式 2：难度梯度组卷 ====================== */

function splitRatio(ratio: DifficultyRatio, total: number): [number, number, number] {
  const r = ratio.easy + ratio.medium + ratio.hard;
  if (r <= 0) return [total, 0, 0];
  const easy = Math.round((ratio.easy / r) * total);
  const medium = Math.round((ratio.medium / r) * total);
  const hard = total - easy - medium;
  if (hard < 0) {
    // 取整溢出时从大档往回收
    return [easy + hard, medium, 0];
  }
  return [easy, medium, hard];
}

function composeDifficultyGradient(
  pool: readonly ComposerQuestion[],
  totalQuestions: number,
  ratio: DifficultyRatio,
  modules: readonly ExamModule[] | undefined,
  rng: Rng,
  warnings: string[]
): ComposerQuestion[] {
  const [easyN, mediumN, hardN] = splitRatio(ratio, totalQuestions);
  const scope =
    modules !== undefined && modules.length > 0
      ? pool.filter((q) => modules.includes(q.module))
      : pool;
  if (scope.length < totalQuestions) {
    warnings.push(
      `题库范围内仅有 ${scope.length} 题（目标 ${totalQuestions} 题），将按实际题量组卷`
    );
  }
  const bands: Array<['easy' | 'medium' | 'hard', number]> = [
    ['easy', easyN],
    ['medium', mediumN],
    ['hard', hardN]
  ];
  const picked: ComposerQuestion[] = [];
  const used = new Set<string>();
  for (const [band, n] of bands) {
    if (n <= 0) continue;
    const bandPool = seededShuffle(
      scope.filter((q) => difficultyBand(q.difficulty) === band && !used.has(q.id)),
      rng
    );
    if (bandPool.length < n) {
      warnings.push(
        `难度档“${band === 'easy' ? '易' : band === 'medium' ? '中' : '难'}”题目不足：需要 ${n} 题，仅能提供 ${bandPool.length} 题`
      );
    }
    for (const q of take(bandPool, n)) {
      used.add(q.id);
      picked.push(q);
    }
  }
  // 各档题目不足导致总量不足时，从剩余题库随机补齐
  if (picked.length < totalQuestions) {
    const rest = seededShuffle(
      scope.filter((q) => !used.has(q.id)),
      rng
    );
    for (const q of take(rest, totalQuestions - picked.length)) {
      used.add(q.id);
      picked.push(q);
    }
  }
  return picked;
}

function take<T>(items: readonly T[], n: number): T[] {
  return items.slice(0, Math.max(0, n));
}

/* ====================== 模式 3：弱项强化组卷 ====================== */

/**
 * 权重公式（提示词 5）：weight = max(0.1, 1 - (accuracy - 0.5))
 * 正确率越低权重越高；正确率 0.5 时权重为 1，高于 0.5 后线性衰减至 0.1 下限。
 */
export function weaknessWeight(accuracy: number): number {
  return Math.max(0.1, 1 - (accuracy - 0.5));
}

function composeWeakness(
  pool: readonly ComposerQuestion[],
  totalQuestions: number,
  weaknesses: Array<{ module: ExamModule; accuracy: number; answered?: number | undefined }>,
  rng: Rng,
  warnings: string[]
): ComposerQuestion[] {
  if (weaknesses.length === 0) {
    warnings.push('未提供任何模块正确率数据，弱项强化退化为随机抽取');
  }
  const moduleSet = new Set(weaknesses.map((w) => w.module));
  const scope = pool.filter((q) => moduleSet.has(q.module));
  if (scope.length < totalQuestions) {
    warnings.push(
      `弱项模块范围内仅有 ${scope.length} 题（目标 ${totalQuestions} 题），将按实际题量组卷`
    );
  }
  const weightByModule = new Map<string, number>();
  const lowSampleModules: string[] = [];
  for (const w of weaknesses) {
    let weight = weaknessWeight(w.accuracy);
    // 样本量 < WEAK_MIN_SAMPLE 的模块正确率噪声大：权重按样本量线性向随机回归
    if (w.answered !== undefined && w.answered < WEAK_MIN_SAMPLE) {
      weight = Math.max(MIN_WEAKNESS_WEIGHT, weight * (w.answered / WEAK_MIN_SAMPLE));
      lowSampleModules.push(`${w.module}（${w.answered} 题）`);
    }
    weightByModule.set(w.module, weight);
  }
  if (lowSampleModules.length > 0) {
    warnings.push(
      `以下模块作答样本不足 ${WEAK_MIN_SAMPLE} 题，正确率置信度低已降权：${lowSampleModules.join('、')}`
    );
  }
  // 只抽目标题量，不再对整个题池做加权洗牌（8.8 万题时旧实现 O(n²) 会卡死）
  return weightedShuffle(
    scope,
    (q) => weightByModule.get(q.module) ?? 1,
    rng,
    Math.min(totalQuestions, scope.length)
  );
}

/* ====================== 模式 4：错题变式组卷 ====================== */

function composeWrongVariation(
  pool: readonly ComposerQuestion[],
  totalQuestions: number,
  wrongQuestionIds: readonly string[],
  rng: Rng,
  warnings: string[],
  includeOriginal = false,
  excluded: ReadonlySet<string> = new Set()
): ComposerQuestion[] {
  const byId = new Map(pool.map((q) => [q.id, q] as const));
  const wrongQuestions = wrongQuestionIds
    .map((id) => byId.get(id))
    .filter((q): q is ComposerQuestion => q !== undefined);
  if (wrongQuestions.length === 0) {
    warnings.push('未找到可用的错题记录，无法生成变式练习');
    return [];
  }
  const shuffledWrong = seededShuffle(wrongQuestions, rng);
  const picked: ComposerQuestion[] = [];
  const usedIds = new Set<string>();
  if (includeOriginal) {
    // 混合模式（错题重做）：原错题前置混入（洗牌序），变式题填充剩余名额；
    // 可用名额包含原错题本身，原错题超出目标时截断（此时全卷为重做）
    for (const q of shuffledWrong) {
      usedIds.add(q.id);
      picked.push(q);
    }
  } else {
    for (const id of wrongQuestionIds) usedIds.add(id); // 变式练习排除原错题本身
  }
  let downgraded = 0;

  // 优先：同 module + 同 sub_module；不足时降级到同 module
  const sameSubPools = new Map<string, ComposerQuestion[]>();
  const sameModulePools = new Map<string, ComposerQuestion[]>();
  // 变式候选才受避重窗口影响；wrongQuestionIds 是用户显式选择的错题种子，
  // 它们本身一定在最近作答集合里，若一并过滤会导致整个错题变式组卷抽不到题。
  for (const q of pool) {
    if (excluded.has(q.id) && !usedIds.has(q.id)) continue;
    const subKey = `${q.module}::${q.subModule}`;
    const modKey = q.module;
    const subList = sameSubPools.get(subKey);
    if (subList !== undefined) subList.push(q);
    else sameSubPools.set(subKey, [q]);
    const modList = sameModulePools.get(modKey);
    if (modList !== undefined) modList.push(q);
    else sameModulePools.set(modKey, [q]);
  }

  const tryPick = (candidates: readonly ComposerQuestion[], need: number): number => {
    let got = 0;
    for (const c of seededShuffle(candidates, rng)) {
      if (got >= need) break;
      if (usedIds.has(c.id)) continue;
      usedIds.add(c.id);
      picked.push(c);
      got += 1;
    }
    return got;
  };

  // 混合模式名额包含原错题；纯变式模式排除原错题后的可用池
  const target = includeOriginal
    ? Math.min(totalQuestions, pool.length)
    : Math.min(totalQuestions, pool.length - wrongQuestions.length);
  if (includeOriginal && picked.length > target) picked.length = target;
  for (const wrong of shuffledWrong) {
    if (picked.length >= target) break;
    const need = target - picked.length;
    const subKey = `${wrong.module}::${wrong.subModule}`;
    const subPool = sameSubPools.get(subKey);
    const got = subPool !== undefined ? tryPick(subPool, need) : 0;
    if (got < need) {
      const modPool = sameModulePools.get(wrong.module);
      const got2 = modPool !== undefined ? tryPick(modPool, need - got) : 0;
      if (got2 > 0) downgraded += 1;
    }
  }
  if (downgraded > 0) {
    warnings.push(`有 ${downgraded} 道错题因同知识点题目不足，变式题从同模块降级抽取`);
  }
  if (picked.length < target) {
    warnings.push(
      includeOriginal
        ? `混合练习仅能提供 ${picked.length} 题（目标 ${target} 题）`
        : `变式练习仅能提供 ${picked.length} 题（目标 ${target} 题）`
    );
  }
  return picked;
}

/* ====================== 模式 5：真题卷组卷 ====================== */

function composeRealPaper(
  pool: readonly ComposerQuestion[],
  source: string,
  byType: Partial<Record<QuestionType, number>> | undefined,
  byModule: ReadonlyArray<{ module: ExamModule; count: number }> | undefined,
  order: 'shuffle' | 'module' | undefined,
  rng: Rng,
  warnings: string[]
): ComposerQuestion[] {
  const paperPool = pool.filter((q) => q.source === source);
  if (paperPool.length === 0) {
    warnings.push(`未找到来源为“${source}”的题目`);
    return [];
  }
  const picked: ComposerQuestion[] = [];
  const used = new Set<string>();

  // 按模块抽取（与 byType 互斥使用；配置了 byModule 时优先）
  if (byModule !== undefined && byModule.length > 0) {
    for (const { module, count } of byModule) {
      const modulePool = seededShuffle(
        paperPool.filter((q) => q.module === module && !used.has(q.id)),
        rng
      );
      if (modulePool.length < count) {
        warnings.push(`真题卷“${source}”中模块 ${module} 仅有 ${modulePool.length} 题（需要 ${count} 题）`);
      }
      for (const q of take(modulePool, count)) {
        used.add(q.id);
        picked.push(q);
      }
    }
    return picked;
  }

  if (byType === undefined || Object.keys(byType).length === 0) {
    const shuffled = seededShuffle(paperPool, rng); // 整卷抽取（顺序打乱防背题）
    if (order !== 'module') return shuffled;
    // 按卷面模块顺序分节（政治理论 → 常识判断 → 言语 → 数量 → 判断 → 资料）；
    // 节内保持洗牌序，避免同一考点连续出现固定顺序。
    const rank = new Map<ExamModule, number>(PAPER_MODULE_ORDER.map((m, i) => [m, i]));
    return [...shuffled].sort(
      (a, b) => (rank.get(a.module) ?? 99) - (rank.get(b.module) ?? 99)
    );
  }
  for (const [type, nRaw] of Object.entries(byType)) {
    const n = Math.floor(Number(nRaw));
    if (!Number.isFinite(n) || n <= 0) continue;
    const typePool = seededShuffle(
      paperPool.filter((q) => q.type === (type as QuestionType) && !used.has(q.id)),
      rng
    );
    if (typePool.length < n) {
      warnings.push(`真题卷“${source}”中题型 ${type} 仅有 ${typePool.length} 题（需要 ${n} 题）`);
    }
    for (const q of take(typePool, n)) {
      used.add(q.id);
      picked.push(q);
    }
  }
  return picked;
}

/* ====================== 模式 6：单考点专项组卷 ====================== */

/**
 * 单考点专项（对标粉笔「考点闯关 / 考点练习」）：只从同一个「模块 + 知识点」内抽题。
 * 抽题顺序走种子洗牌，保证同 seed 可复现；题量不足时给出 warning 而不是静默少题。
 */
function composeSubModule(
  pool: readonly ComposerQuestion[],
  module: ExamModule,
  subModule: string,
  totalQuestions: number,
  rng: Rng,
  warnings: string[]
): ComposerQuestion[] {
  const scope = pool.filter((q) => q.module === module && q.subModule === subModule);
  if (scope.length === 0) {
    warnings.push(`考点「${subModule === '' ? '未分类' : subModule}」在当前筛选条件下没有可用题目`);
    return [];
  }
  if (scope.length < totalQuestions) {
    warnings.push(
      `考点「${subModule === '' ? '未分类' : subModule}」题量不足：需要 ${totalQuestions} 题，仅能提供 ${scope.length} 题`
    );
  }
  return take(seededShuffle(scope, rng), Math.min(totalQuestions, scope.length));
}

/* ====================== 模式 7：专题多考点随机组卷 ====================== */

/**
 * 专题随机组卷：按用户选中的「模块 + 知识点」逐项分配题量，
 * 每个考点内部走种子洗牌随机抽取，保证同一 seed 可复现。
 * 题量不足时保留实际能抽到的题并给出 warning，不拿别的考点凑数（避免题量与承诺不符）。
 */
function composeTopic(
  pool: readonly ComposerQuestion[],
  targets: readonly { module: ExamModule; subModule: string; count: number }[],
  rng: Rng,
  warnings: string[]
): ComposerQuestion[] {
  const picked: ComposerQuestion[] = [];
  const used = new Set<string>();
  for (const target of targets) {
    const wanted = Math.max(0, Math.floor(target.count));
    if (wanted === 0) continue;
    const scope = pool.filter(
      (q) => q.module === target.module && q.subModule === target.subModule && !used.has(q.id)
    );
    if (scope.length === 0) {
      warnings.push(
        `考点「${target.subModule === '' ? '未分类' : target.subModule}」在当前筛选条件下没有可用题目`
      );
      continue;
    }
    if (scope.length < wanted) {
      warnings.push(
        `考点「${target.subModule === '' ? '未分类' : target.subModule}」题量不足：需要 ${wanted} 题，仅能提供 ${scope.length} 题`
      );
    }
    for (const q of take(seededShuffle(scope, rng), Math.min(wanted, scope.length))) {
      if (used.has(q.id)) continue;
      used.add(q.id);
      picked.push(q);
    }
  }
  return picked;
}

/* ====================== 主入口 ====================== */

export function composePaper(input: ComposeInput): ComposeResult {
  const warnings: string[] = [];
  const rng = mulberry32(input.config.seed ?? randomSeedFallback());
  const excluded = computeExcluded(input);
  // 错题变式的种子题本身就在「最近作答」里：不能先按避重窗口过滤掉，
  // 否则 byId 找不到任何错题。变式候选的避重由 composeWrongVariation 内部处理。
  const usablePool =
    input.config.mode === 'wrong_variation'
      ? filterByYear(input.pool, input.config.yearFrom, warnings)
      : filterByYear(filterExcluded(input.pool, excluded), input.config.yearFrom, warnings);

  let picked: ComposerQuestion[] = [];
  switch (input.config.mode) {
    case 'module_balance':
      picked = composeModuleBalance(
        usablePool,
        input.config.moduleCounts,
        input.config.subModuleCounts,
        rng,
        warnings
      );
      break;
    case 'difficulty_gradient':
      picked = composeDifficultyGradient(
        usablePool,
        input.config.totalQuestions,
        input.config.ratio,
        input.config.modules,
        rng,
        warnings
      );
      break;
    case 'weakness':
      picked = composeWeakness(
        usablePool,
        input.config.totalQuestions,
        input.config.weaknesses,
        rng,
        warnings
      );
      break;
    case 'wrong_variation':
      picked = composeWrongVariation(
        usablePool,
        input.config.totalQuestions,
        input.config.wrongQuestionIds,
        rng,
        warnings,
        input.config.includeOriginal === true,
        excluded
      );
      break;
    case 'real_paper':
      picked = composeRealPaper(
        usablePool,
        input.config.source,
        input.config.byType,
        input.config.byModule,
        input.config.order,
        rng,
        warnings
      );
      break;
    case 'sub_module':
      picked = composeSubModule(
        usablePool,
        input.config.module,
        input.config.subModule,
        input.config.totalQuestions,
        rng,
        warnings
      );
      break;
    case 'topic':
      picked = composeTopic(usablePool, input.config.targets, rng, warnings);
      break;
    default: {
      // 穷尽检查：ComposeConfig 是可辨识联合，此分支不可达
      const exhaustive: never = input.config;
      void exhaustive;
      picked = [];
    }
  }

  // 输出去重（防御性）
  const seen = new Set<string>();
  const uniquePicked = picked.filter((q) => {
    if (seen.has(q.id)) return false;
    seen.add(q.id);
    return true;
  });

  const meta = {
    ...distributeMeta(uniquePicked),
    totalTimeEstimateSeconds: estimateTime(uniquePicked, input.avgTimeByModule),
    warnings
  };
  return { questionIds: uniquePicked.map((q) => q.id), meta };
}

/**
 * 未提供 seed 时的种子来源。
 * 组卷引擎本身禁止 Math.random 做可复现逻辑；仅当用户未要求复现时
 * 才用 Math.random 生成一次初始种子（等价于“随机组卷”）。
 */
function randomSeedFallback(): number {
  return Math.floor(Math.random() * 2 ** 31);
}
