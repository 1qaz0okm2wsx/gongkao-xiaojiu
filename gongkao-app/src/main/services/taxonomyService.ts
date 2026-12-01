/**
 * services/taxonomyService.ts — 考点体系自动归类 / 命名对齐（落地 shared/fenbiTaxonomy.ts）。
 *
 * 背景：`shared/fenbiTaxonomy.ts` 是粉笔题库知识点树的实录（行测 4 级 + 申论 3 级），
 * 此前只作为考点目录页的静态参考展示，没有参与任何数据处理。
 * 本服务把它变成可用的「题库整理」能力：
 *
 * 1. **扁平化索引**：把树展开成 `{ module, path, name, depth }` 列表，便于匹配。
 * 2. **建议对齐**：对题库里已存在的 subModule 名称，给出「应归到哪个标准考点」的建议
 *    （精确同名 → 包含关系 → 去修饰词相似），并标注置信度，供用户人工确认后批量改写。
 * 3. **自动归类**：导入题目时若 subModule 为空或明显不规范，按题干关键词 + 模块给候选考点。
 *
 * 设计原则：**只做建议，绝不静默改写用户数据**。命名是用户资产，
 * 自动改错的代价远高于让用户点一下确认。
 */
import { and, eq } from 'drizzle-orm';
import {
  SHENLUN_TAXONOMY,
  XINGCE_TAXONOMY,
  type TaxonomyNode
} from '@shared/fenbiTaxonomy';
import type { ExamModule } from '@shared/types';
import type { DbContext } from '@main/db/client';
import { questions } from '@main/db/schema';
import { queryAll } from '@main/db/sql';

/** 标准考点条目（扁平化后的一行） */
export interface TaxonomyEntry {
  /** 归属模块（行测六大模块 / 申论五大题型） */
  module: ExamModule;
  /** 从根到本节点的完整路径，如 ['言语理解与表达', '逻辑填空', '成语辨析'] */
  path: string[];
  /** 节点名（path 末端） */
  name: string;
  /** 深度：1=模块级，2=一级考点，3=二级考点，4=三级考点 */
  depth: number;
}

/**
 * 树根名称 → ExamModule 的映射。
 * 粉笔的树根用中文全称，项目内部用英文枚举；此处是唯一的翻译点，
 * 保证分类结果能直接写进 questions.module。
 */
const ROOT_TO_MODULE: Readonly<Record<string, ExamModule>> = {
  // 行测
  政治理论: 'political_theory',
  常识判断: 'common_knowledge',
  言语理解与表达: 'verbal',
  数量关系: 'quantitative',
  判断推理: 'judgment',
  资料分析: 'data_analysis',
  // 申论（树根可能是题型名，按题型映射）
  摘抄: 'shenlun_summary',
  概括归纳: 'shenlun_summary',
  分析推导: 'shenlun_analysis',
  综合分析: 'shenlun_analysis',
  提出对策: 'shenlun_countermeasure',
  文章写作: 'shenlun_essay',
  应用文写作: 'shenlun_practical_writing'
};

function flatten(
  nodes: ReadonlyArray<TaxonomyNode>,
  rootName: string,
  module: ExamModule,
  prefix: string[],
  out: TaxonomyEntry[]
): void {
  for (const node of nodes) {
    const path = [...prefix, node.name];
    out.push({ module, path, name: node.name, depth: path.length });
    if (node.children !== undefined && node.children.length > 0) {
      flatten(node.children, rootName, module, path, out);
    }
  }
}

/** 构建扁平化考点索引（模块化，惰性缓存一次） */
let cached: TaxonomyEntry[] | null = null;

export function buildTaxonomyIndex(): TaxonomyEntry[] {
  if (cached !== null) return cached;
  const out: TaxonomyEntry[] = [];
  for (const root of XINGCE_TAXONOMY) {
    const module = ROOT_TO_MODULE[root.name];
    if (module === undefined) continue;
    // 根节点自身也算一条（depth=1，模块级）
    out.push({ module, path: [root.name], name: root.name, depth: 1 });
    if (root.children !== undefined) {
      flatten(root.children, root.name, module, [root.name], out);
    }
  }
  for (const root of SHENLUN_TAXONOMY) {
    const module = ROOT_TO_MODULE[root.name];
    if (module === undefined) continue;
    out.push({ module, path: [root.name], name: root.name, depth: 1 });
    if (root.children !== undefined) {
      flatten(root.children, root.name, module, [root.name], out);
    }
  }
  cached = out;
  return out;
}

/** 去掉常见修饰词，提升「言语理解与表达」vs「言语理解」这类变体的匹配率 */
function normalizeName(name: string): string {
  return name
    // 半角空白 + 全角空格（\u3000）
    .replace(/[\s\u3000]/g, '')
    .replace(/[（(].*?[)）]/g, '') // 去掉括号补充说明
    .replace(/(?:专题|模块|部分|板块|考点|练习|专项)$/g, '')
    .toLowerCase();
}

/** 编辑距离（用于近似匹配；短字符串够用） */
function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(
        (cur[j - 1] ?? 0) + 1,
        (prev[j] ?? 0) + 1,
        (prev[j - 1] ?? 0) + cost
      );
    }
    prev = cur;
  }
  return prev[b.length] ?? 0;
}

/** 对齐建议（用户确认后才会真正改写题目） */
export interface AlignmentSuggestion {
  /** 题库里现有的 subModule 名称 */
  current: string;
  /** 该名称当前所属模块（定位源题必须用它，而不是建议的目标模块） */
  currentModule: ExamModule;
  /** 该名称下的题目数 */
  questionCount: number;
  /** 建议对齐到的标准考点路径（null = 没找到可信匹配） */
  suggestedPath: string[] | null;
  suggestedModule: ExamModule | null;
  /** 匹配置信度 0–1 */
  confidence: number;
  /** 匹配方式，供 UI 解释「为什么这么建议」 */
  reason: 'exact' | 'contains' | 'similar' | 'none';
}

/**
 * 为一批「现有 subModule 名称」生成对齐建议。
 *
 * 匹配优先级（命中即返回，置信度递减）：
 * 1. exact —— 归一化后完全相等（1.0）
 * 2. contains —— 一方包含另一方且长度差 ≤ 4（0.85）
 * 3. similar —— 编辑距离 ≤ max(1, 长度/4)（0.6~0.75）
 * 4. none —— 无匹配（0.0）
 */
export function suggestAlignments(
  existing: ReadonlyArray<{ subModule: string; module: ExamModule; questionCount: number }>
): AlignmentSuggestion[] {
  const index = buildTaxonomyIndex();
  const out: AlignmentSuggestion[] = [];

  for (const item of existing) {
    const raw = item.subModule.trim();
    if (raw === '') continue;
    const norm = normalizeName(raw);

    // 精确同名（同模块优先，跨模块也接受但降权）
    let best: TaxonomyEntry | null = null;
    let bestScore = 0;
    let bestReason: AlignmentSuggestion['reason'] = 'none';

    for (const entry of index) {
      const entryNorm = normalizeName(entry.name);
      if (entryNorm.length === 0) continue;
      const sameModule = entry.module === item.module;
      let score = 0;
      let reason: AlignmentSuggestion['reason'] = 'none';

      if (entryNorm === norm) {
        score = sameModule ? 1 : 0.9;
        reason = 'exact';
      } else if (
        (entryNorm.includes(norm) || norm.includes(entryNorm)) &&
        Math.abs(entryNorm.length - norm.length) <= 4
      ) {
        const shorter = Math.min(entryNorm.length, norm.length);
        const longer = Math.max(entryNorm.length, norm.length);
        score = (sameModule ? 0.85 : 0.75) * (shorter / longer);
        reason = 'contains';
      } else if (norm.length >= 2 && entryNorm.length >= 2) {
        const dist = levenshtein(norm, entryNorm);
        const tolerance = Math.max(1, Math.floor(norm.length / 4));
        if (dist <= tolerance) {
          score = (sameModule ? 0.72 : 0.6) * (1 - dist / (norm.length + 1));
          reason = 'similar';
        }
      }

      if (score > bestScore) {
        best = entry;
        bestScore = score;
        bestReason = reason;
      }
    }

    out.push({
      current: raw,
      currentModule: item.module,
      questionCount: item.questionCount,
      suggestedPath: best !== null && bestScore > 0.3 ? best.path : null,
      suggestedModule: best !== null && bestScore > 0.3 ? best.module : null,
      confidence: Math.round(bestScore * 100) / 100,
      reason: bestScore > 0.3 ? bestReason : 'none'
    });
  }

  // 建议按题目数降序（先整理影响面最大的），无建议的排后面
  return out.sort((a, b) => {
    const aHas = a.suggestedPath !== null ? 1 : 0;
    const bHas = b.suggestedPath !== null ? 1 : 0;
    if (aHas !== bHas) return bHas - aHas;
    if (aHas === 1 && bHas === 1) {
      if (b.confidence !== a.confidence) return b.confidence - a.confidence;
    }
    return b.questionCount - a.questionCount;
  });
}

/** 单条名称匹配（导入时给贴士用；不做批量统计） */
export function matchSingle(subModule: string, module: ExamModule): AlignmentSuggestion {
  return (
    suggestAlignments([{ subModule, module, questionCount: 1 }])[0] ?? {
      current: subModule,
      currentModule: module,
      questionCount: 1,
      suggestedPath: null,
      suggestedModule: null,
      confidence: 0,
      reason: 'none'
    }
  );
}

/** 某模块下的标准考点（含层级，供 UI 选择器使用） */
export function taxonomyByModule(module: ExamModule): TaxonomyEntry[] {
  return buildTaxonomyIndex().filter((e) => e.module === module);
}

/* ============================== 题库对齐（读写数据库） ============================== */

/** 扫描题库现有 subModule（按模块聚合题量），生成对齐建议 */
export function scanBankAlignments(ctx: DbContext): AlignmentSuggestion[] {
  const rows = queryAll<{ sub_module: string; module: string; c: number }>(
    ctx.raw,
    `SELECT sub_module, module, COUNT(*) AS c FROM questions
     WHERE TRIM(sub_module) != ''
     GROUP BY sub_module, module`
  );
  return suggestAlignments(
    rows.map((r) => ({
      subModule: r.sub_module,
      module: r.module as ExamModule,
      questionCount: r.c
    }))
  );
}

/**
 * 执行批量对齐：把题目 A 的 subModule 改写成 B。
 *
 * 安全性：
 * - 只改 sub_module 文本，不动题干/答案/统计，**不会产生重复题**（指纹基于题干）；
 * - 每步用 (module, from) 精确定位，避免跨模块误改；
 * - 调用方（UI）必须先让用户确认建议清单。
 */
export function applyAlignments(
  ctx: DbContext,
  renames: ReadonlyArray<{
    from: string;
    to: string;
    /** 兼容旧调用：既当来源模块也当目标模块 */
    module?: ExamModule;
    fromModule?: ExamModule;
    toModule?: ExamModule;
  }>
): number {
  let updated = 0;
  ctx.orm.transaction(() => {
    for (const r of renames) {
      const from = r.from.trim();
      const to = r.to.trim();
      const fromModule = r.fromModule ?? r.module;
      const toModule = r.toModule ?? fromModule;
      if (from === '' || to === '' || fromModule === undefined || toModule === undefined) continue;
      if (from === to && fromModule === toModule) continue;
      // 用**原模块**定位源题；跨模块对齐时同时改写 module 与 subModule。
      // 旧实现用 suggestedModule（目标模块）做来源筛选，跨模块建议永远命中 0 道题。
      const result = ctx.orm
        .update(questions)
        .set({ module: toModule, subModule: to, updatedAt: Date.now() })
        .where(and(eq(questions.module, fromModule), eq(questions.subModule, from)))
        .run();
      updated += result.changes;
    }
  });
  return updated;
}
