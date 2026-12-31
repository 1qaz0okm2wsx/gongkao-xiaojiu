/**
 * sourcePoolSampler.ts — 智能组卷抽题池的纯函数实现。
 *
 * 设计目标：不要把 887,538 个卷面题位全部展开成对象。
 * 只按「试卷 × 章节」建立约 4.1 万条区间索引，抽样时再从 questionIds 取题号，
 * 只物化本次选中的题（通常约 130 条）。这样既保持随机性，又把常驻内存从约 58MB
 * 降到个位数 MB。纯函数便于单测，不依赖 Electron / SQLite / 文件系统。
 */
import type { QuestionImportDto } from '@shared/types';

export type SourceModule = QuestionImportDto['module'];

export interface SourcePoolPaper {
  paperId: number;
  year: number;
  difficulty: number;
  region: string;
  questionIds: Array<number | string>;
  chapters: Array<{
    name: string;
    questionCount: number;
    timeSeconds?: number | undefined;
  }>;
}

export interface SourcePoolSegment {
  paperId: number;
  module: SourceModule;
  /** 在 paper.questionIds 中的起始下标 */
  start: number;
  /** 该章节实际可用题位数（按 questionIds 长度截断） */
  count: number;
  year: number;
  difficulty: number;
  region: string;
  /** 单题平均建议用时（秒） */
  timePer: number;
}

export interface SelectedSourceEntry {
  paperId: number;
  externalId: string;
  module: SourceModule;
  /** 宽口径子模块（仅智能组卷按子模块抽题时填充） */
  subModule?: string | undefined;
  year: number;
  difficulty: number;
  region: string;
  timeSeconds: number;
}

/**
 * 把 catalog.papers 转成「章节区间」索引。
 * - 章节声明题量大于 questionIds 实际长度时按实际长度截断，避免越界；
 * - 空章节不生成区间。
 */
export function buildSourcePoolSegments(
  papers: ReadonlyArray<SourcePoolPaper>,
  moduleForChapter: (name: string) => SourceModule
): Map<string, SourcePoolSegment[]> {
  const byModule = new Map<string, SourcePoolSegment[]>();
  for (const paper of papers) {
    const chapters = Array.isArray(paper.chapters) ? paper.chapters : [];
    const ids = paper.questionIds;
    let index = 0;
    for (const chapter of chapters) {
      const module = moduleForChapter(chapter.name);
      const declared = Math.max(0, Number(chapter.questionCount) || 0);
      const available = Math.min(declared, Math.max(0, ids.length - index));
      if (available > 0) {
        const timePer =
          typeof chapter.timeSeconds === 'number' && declared > 0
            ? chapter.timeSeconds / declared
            : 60;
        const list = byModule.get(module) ?? [];
        list.push({
          paperId: paper.paperId,
          module,
          start: index,
          count: available,
          year: paper.year,
          difficulty: paper.difficulty,
          region: paper.region,
          timePer
        });
        byModule.set(module, list);
      }
      index += declared;
      if (index >= ids.length) break;
    }
  }
  return byModule;
}

/**
 * 按章节题量加权抽样，返回本次真正选中的题位。
 * 先做「加权随机 + 拒绝重试」；如果避重集合很大导致重试上限内凑不满，
 * 再按随机起点做一次兜底扫描（返回结果仍是随机的，且不会重复）。
 */
export function sampleSourceSegments(
  segments: ReadonlyArray<SourcePoolSegment>,
  paperById: ReadonlyMap<number, Pick<SourcePoolPaper, 'paperId' | 'questionIds'>>,
  want: number,
  used: Set<string>,
  recent: ReadonlySet<string> | null,
  rng: () => number,
  weightOf?: (segment: SourcePoolSegment) => number
): { picked: SelectedSourceEntry[]; available: number } {
  if (want <= 0 || segments.length === 0) return { picked: [], available: 0 };
  const cumulative: number[] = [];
  let total = 0;
  for (const segment of segments) {
    const weight = weightOf === undefined ? 1 : Math.max(0, weightOf(segment));
    total += segment.count * weight;
    cumulative.push(total);
  }
  const available = segments.reduce((sum, segment) => sum + segment.count, 0);
  if (total === 0 || available === 0) return { picked: [], available: 0 };

  const picked: SelectedSourceEntry[] = [];
  const target = Math.min(want, available);
  const attemptsLimit = Math.max(2_000, target * 200);
  let attempts = 0;

  const materialize = (segment: SourcePoolSegment, offset: number): boolean => {
    const paper = paperById.get(segment.paperId);
    if (paper === undefined) return false;
    const rawId = paper.questionIds[segment.start + offset];
    if (rawId === undefined) return false;
    const externalId = String(rawId);
    if (used.has(externalId)) return false;
    if (recent !== null && recent.has(externalId)) return false;
    used.add(externalId);
    picked.push({
      paperId: segment.paperId,
      externalId,
      module: segment.module,
      year: segment.year,
      difficulty: segment.difficulty,
      region: segment.region,
      timeSeconds: segment.timePer
    });
    return true;
  };

  while (picked.length < target && attempts < attemptsLimit) {
    attempts += 1;
    const roll = rng() * total;
    // 二分找到第一个「累计题量 > roll」的区间
    let lo = 0;
    let hi = segments.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((cumulative[mid] as number) > roll) hi = mid;
      else lo = mid + 1;
    }
    const segment = segments[lo] as SourcePoolSegment;
    materialize(segment, Math.floor(rng() * segment.count));
  }

  if (picked.length < target) {
    // 兜底：避重集合很大导致拒绝重试没凑满时，按权重顺序（Efraimidis–Spirakis 加权无放回抽样）
    // 遍历区间，而不是均匀随机起点线性扫描 —— 近年的题 / 高权重章节仍优先被抽到（P2-64）。
    const weightedOrder = segments
      .map((segment, index) => {
        const weight = weightOf === undefined ? 1 : Math.max(0, weightOf(segment));
        const key = weight <= 0 ? 0 : Math.pow(Math.max(rng(), Number.MIN_VALUE), 1 / weight);
        return { segment, key, index };
      })
      .filter((item) => item.key > 0)
      .sort((a, b) => b.key - a.key || a.index - b.index)
      .map((item) => item.segment);
    for (const segment of weightedOrder) {
      if (picked.length >= target) break;
      const offsetStart = Math.floor(rng() * segment.count);
      for (let o = 0; o < segment.count && picked.length < target; o += 1) {
        materialize(segment, (offsetStart + o) % segment.count);
      }
    }
  }

  return { picked, available };
}