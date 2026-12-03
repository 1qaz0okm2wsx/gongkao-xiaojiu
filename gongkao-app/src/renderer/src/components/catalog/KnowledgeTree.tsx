/**
 * components/catalog/KnowledgeTree.tsx — 知识点树（对标粉笔的三栏行：名称 | 进度或数量 | 去练习）。
 *
 * 两种展示模式：
 * - 进度模式（题库首页「专项练习」）：中栏是「已做/题库题量」，可选展示掌握状态；
 *   进度按每题最近一次作答统计（重复刷不虚增），正确率只按有客观判分的题计算。
 * - 数量模式（错题本 / 收藏 / 笔记）：中栏是「N道」，只列出有题的考点，按钮为「开始练习」。
 * 一级 = 模块（可展开/收起，行尾是整个模块的合计）；二级 = 知识点（subModule）。
 */
import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { EXAM_MODULE_LABELS } from '@shared/types';
import type { ExamModule, KnowledgeCountRow, SubModuleCatalogRow, SubModuleStatus } from '@shared/types';

export interface KnowledgePracticeTarget {
  module: ExamModule;
  /** null = 整个模块；否则为该知识点 */
  subModule: string | null;
  row?: TreeRow | undefined;
}

interface TreeRow {
  key: string;
  module: ExamModule;
  subModule: string;
  total: number;
  answered: number;
  judged: number;
  correct: number;
  count: number;
  status?: SubModuleStatus | undefined;
}

interface ModuleNode {
  module: ExamModule;
  rows: TreeRow[];
  total: number;
  answered: number;
  judged: number;
  correct: number;
  count: number;
}

interface KnowledgeTreeProps {
  /** 进度模式数据（与 counts 二选一） */
  rows?: SubModuleCatalogRow[] | undefined;
  /** 数量模式数据（与 rows 二选一）：只传入有题的考点 */
  counts?: KnowledgeCountRow[] | undefined;
  /** 固定展示的模块与顺序：即使题库为 0 也显示这些模块（首页专项练习用） */
  modules?: readonly ExamModule[] | undefined;
  /** 每个模块顶部显示「全部」行（大模块/大考点练习入口） */
  showModuleAll?: boolean;
  /** 首页专用的模块显示名（申论去掉「申论·」前缀） */
  labels?: Partial<Record<ExamModule, string>> | undefined;
  /** 默认全部收起 */
  defaultCollapsed?: boolean;
  /** 行尾是否显示掌握状态标签（仅进度模式） */
  showStatus?: boolean;
  /** 行尾按钮文案，默认「去练习」 */
  actionLabel?: string;
  /** 行尾操作样式：link=文字链接（首页）/ pill=描边胶囊（错题本，对标粉笔） */
  actionStyle?: 'link' | 'pill';
  /** 更宽松的行距与细分隔线（错题本对标粉笔） */
  roomy?: boolean;
  onPractice: (target: KnowledgePracticeTarget) => void;
}

const STATUS_LABEL: Record<SubModuleStatus, { text: string; cls: string }> = {
  weak: { text: '薄弱', cls: 'bg-red-50 text-red-500 dark:bg-red-900/30 dark:text-red-300' },
  watch: { text: '待关注', cls: 'bg-amber-50 text-amber-600 dark:bg-amber-900/30 dark:text-amber-300' },
  good: { text: '已掌握', cls: 'bg-emerald-50 text-emerald-600 dark:bg-emerald-900/30 dark:text-emerald-300' },
  unpracticed: { text: '未练习', cls: 'bg-slate-100 text-slate-500 dark:bg-slate-700 dark:text-slate-300' }
};

const STATUS_RANK: Record<SubModuleStatus, number> = { weak: 0, watch: 1, unpracticed: 2, good: 3 };

function accuracyText(node: { judged: number; correct: number }): { text: string; cls: string } {
  if (node.judged === 0) return { text: '—', cls: 'text-slate-400' };
  const acc = node.correct / node.judged;
  if (acc < 0.6) return { text: `${Math.round(acc * 100)}%`, cls: 'text-red-500' };
  if (acc < 0.75) return { text: `${Math.round(acc * 100)}%`, cls: 'text-amber-500' };
  return { text: `${Math.round(acc * 100)}%`, cls: 'text-emerald-600 dark:text-emerald-400' };
}

function toTreeRows(rows: SubModuleCatalogRow[]): TreeRow[] {
  return rows.map((r) => ({
    key: `${r.module}::${r.subModule}`,
    module: r.module,
    subModule: r.subModule,
    total: r.total,
    answered: r.answered,
    judged: r.judged,
    correct: r.correct,
    count: 0,
    status: r.status
  }));
}

function toCountRows(counts: KnowledgeCountRow[]): TreeRow[] {
  return counts.map((r) => ({
    key: `${r.module}::${r.subModule}`,
    module: r.module,
    subModule: r.subModule,
    total: 0,
    answered: 0,
    judged: 0,
    correct: 0,
    count: r.count
  }));
}

export function KnowledgeTree({
  rows,
  counts,
  modules: fixedModules,
  showModuleAll = false,
  labels,
  defaultCollapsed = false,
  showStatus = false,
  actionLabel = '去练习',
  actionStyle = 'link',
  roomy = false,
  onPractice
}: KnowledgeTreeProps): JSX.Element {
  const countMode = counts !== undefined;
  const source: TreeRow[] = countMode ? toCountRows(counts ?? []) : toTreeRows(rows ?? []);

  // 按模块聚合（保持后端给出的模块顺序；fixedModules 提供固定模块与顺序）
  const modules = useMemo<ModuleNode[]>(() => {
    const order: ExamModule[] = fixedModules !== undefined ? [...fixedModules] : [];
    const map = new Map<ExamModule, ModuleNode>();
    if (fixedModules !== undefined) {
      for (const module of fixedModules) {
        map.set(module, {
          module,
          rows: [],
          total: 0,
          answered: 0,
          judged: 0,
          correct: 0,
          count: 0
        });
      }
    }
    for (const r of source) {
      if (fixedModules !== undefined && !fixedModules.includes(r.module)) continue;
      let node = map.get(r.module);
      if (node === undefined) {
        node = { module: r.module, rows: [], total: 0, answered: 0, judged: 0, correct: 0, count: 0 };
        map.set(r.module, node);
        order.push(r.module);
      }
      node.rows.push(r);
      node.total += r.total;
      node.answered += r.answered;
      node.judged += r.judged;
      node.correct += r.correct;
      node.count += r.count;
    }
    // 进度模式：薄弱考点排前面；数量模式：题多的考点排前面
    for (const node of map.values()) {
      node.rows.sort((a, b) => {
        if (countMode) return b.count - a.count;
        const d = STATUS_RANK[a.status ?? 'unpracticed'] - STATUS_RANK[b.status ?? 'unpracticed'];
        return d !== 0 ? d : b.total - a.total;
      });
    }
    return order.map((m) => map.get(m)).filter((n): n is ModuleNode => n !== undefined);
  }, [source, countMode, fixedModules]);

  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(
    () => new Set(defaultCollapsed ? modules.map((m) => m.module) : [])
  );

  const toggle = (module: ExamModule): void => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(module)) next.delete(module);
      else next.add(module);
      return next;
    });
  };

  const valueText = (node: ModuleNode | TreeRow): string =>
    countMode ? `${node.count}道` : `${node.answered}/${node.total}`;

  const linkCls =
    'shrink-0 text-xs text-slate-500 transition-colors hover:text-[#4775FE] dark:text-slate-400 dark:hover:text-blue-300';
  const actionCls =
    actionStyle === 'pill'
      ? 'inline-flex w-20 shrink-0 items-center justify-center rounded-full border border-slate-200 px-3 py-1 text-xs text-slate-600 transition-colors hover:border-[#4775FE] hover:text-[#4775FE] dark:border-slate-600 dark:text-slate-300 dark:hover:border-blue-400 dark:hover:text-blue-300'
      : `${linkCls} w-20 text-right`;
  const actionSuffix = actionStyle === 'link' ? ' ›' : '';

  return (
    <div className="divide-y divide-slate-100 dark:divide-slate-700/60">
      {modules.map((m) => {
        const open = !collapsed.has(m.module);
        const acc = accuracyText(m);
        return (
          <div key={m.module}>
            {/* 一级：模块行 */}
            <div className={`flex items-center gap-2 ${roomy ? 'py-3' : 'py-2.5'}`}>
              <button
                type="button"
                onClick={() => toggle(m.module)}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                aria-expanded={open}
              >
                {open ? (
                  <ChevronDown size={14} className="shrink-0 text-[#4775FE]" />
                ) : (
                  <ChevronRight size={14} className="shrink-0 text-[#4775FE]" />
                )}
                <span className="truncate text-sm font-semibold text-slate-800 dark:text-slate-100">
                  {labels?.[m.module] ?? EXAM_MODULE_LABELS[m.module] ?? m.module}
                </span>
              </button>
              {!showModuleAll && (
                <span className="w-28 shrink-0 text-center text-xs text-slate-500 tabular-nums">
                  {valueText(m)}
                  {!countMode && showStatus && <span className={`ml-2 font-medium ${acc.cls}`}>{acc.text}</span>}
                </span>
              )}
              {!showModuleAll && (
                <button
                  type="button"
                  className={actionCls}
                  onClick={() => onPractice({ module: m.module, subModule: null })}
                >
                  {actionLabel}
                  {actionSuffix}
                </button>
              )}
              {showModuleAll && <span className="w-20 shrink-0" />}
            </div>

            {/* 二级：知识点行 */}
            {open && (
              <ul
                className={`ml-5 border-l border-slate-200 pl-3 dark:border-slate-700 ${
                  roomy ? 'divide-y divide-slate-100 dark:divide-slate-700/60' : ''
                }`}
              >
                {showModuleAll && (
                  <li className={`flex items-center gap-2 ${roomy ? 'py-2.5' : 'py-1.5'}`}>
                    <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-slate-700 dark:text-slate-200">
                      全部
                    </span>
                    <span className="w-28 shrink-0 text-center text-xs text-slate-500 tabular-nums">
                      {valueText(m)}
                      {!countMode && showStatus && <span className={`ml-2 ${acc.cls}`}>{acc.text}</span>}
                    </span>
                    <button
                      type="button"
                      className={`${actionCls} disabled:cursor-not-allowed disabled:opacity-40`}
                      disabled={countMode && m.count === 0}
                      onClick={() => onPractice({ module: m.module, subModule: null })}
                    >
                      {actionLabel}
                      {actionSuffix}
                    </button>
                  </li>
                )}
                {m.rows.map((r) => {
                  const status = STATUS_LABEL[r.status ?? 'unpracticed'];
                  const rowAcc = accuracyText(r);
                  return (
                    <li key={r.key} className={`flex items-center gap-2 ${roomy ? 'py-2.5' : 'py-1.5'}`}>
                      <button
                        type="button"
                        onClick={() => onPractice({ module: r.module, subModule: r.subModule, row: r })}
                        className="group min-w-0 flex-1 truncate text-left text-[13px] text-slate-700 hover:text-[#4775FE] dark:text-slate-200 dark:hover:text-blue-300"
                        title="开始该知识点的练习"
                      >
                        {r.subModule === '' ? '未分类考点' : r.subModule}
                        {!countMode && showStatus && (
                          <span className={`ml-2 rounded px-1.5 py-0.5 text-[10px] leading-none ${status.cls}`}>
                            {status.text}
                          </span>
                        )}
                      </button>
                      <span className="w-28 shrink-0 text-center text-xs text-slate-500 tabular-nums">
                        {valueText(r)}
                        {!countMode && showStatus && <span className={`ml-2 ${rowAcc.cls}`}>{rowAcc.text}</span>}
                      </span>
                      <button
                        type="button"
                        className={actionCls}
                        onClick={() => onPractice({ module: r.module, subModule: r.subModule, row: r })}
                      >
                        {actionLabel}
                        {actionSuffix}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        );
      })}
    </div>
  );
}
