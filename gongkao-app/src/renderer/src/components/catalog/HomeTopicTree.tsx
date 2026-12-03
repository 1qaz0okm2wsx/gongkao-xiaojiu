/**
 * components/catalog/HomeTopicTree.tsx — 首页「专项练习」的模块 + 标准考点目录。
 *
 * 与旧 KnowledgeTree 的区别：
 * - 行测固定显示 6 个模块，申论固定显示 5 个模块（即使题库为 0 题也直接展示）；
 * - 行测模块下直接展开考点目录的下级目录（XINGCE_TAXONOMY，多级）；
 * - 每个模块有「全部」行，每个目录节点后面都有「去练习 ›」，不另设开始练习按钮；
 * - 有题库数据时点击具体考点按考点练习；父目录按整个模块练习；题库为空时按钮置灰；
 * - 展开/收起状态写入 localStorage，跨页面与重启保持上次状态。
 */
import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { XINGCE_TAXONOMY, type TaxonomyNode } from '@shared/fenbiTaxonomy';
import type { ExamModule, SubModuleCatalogRow } from '@shared/types';

/** 专项练习考点目录的展开/收起状态：记住上次状态，跨页面与重启保持 */
const COLLAPSED_STORAGE_KEY = 'ui.topicTree.collapsed.v1';

export interface HomeTopicTarget {
  module: ExamModule;
  subModule: string | null;
}

const XINGCE_MODULES: readonly ExamModule[] = [
  'political_theory',
  'common_knowledge',
  'verbal',
  'quantitative',
  'judgment',
  'data_analysis'
];
const SHENLUN_MODULES: readonly ExamModule[] = [
  'shenlun_summary',
  'shenlun_analysis',
  'shenlun_countermeasure',
  'shenlun_practical_writing',
  'shenlun_essay'
];

const MODULE_LABELS: Record<string, string> = {
  political_theory: '政治理论',
  common_knowledge: '常识判断',
  verbal: '言语理解与表达',
  quantitative: '数量关系',
  judgment: '判断推理',
  data_analysis: '资料分析',
  shenlun_summary: '归纳概括',
  shenlun_analysis: '综合分析',
  shenlun_countermeasure: '提出对策',
  shenlun_practical_writing: '贯彻执行',
  shenlun_essay: '文章写作'
};

/** 行测模块名 -> 标准考点目录里的顶级节点 */
const TAXONOMY_TOP_BY_MODULE: Partial<Record<ExamModule, TaxonomyNode>> = {
  political_theory: XINGCE_TAXONOMY.find((node) => node.name === '政治理论'),
  common_knowledge: XINGCE_TAXONOMY.find((node) => node.name === '常识判断'),
  verbal: XINGCE_TAXONOMY.find((node) => node.name === '言语理解与表达'),
  quantitative: XINGCE_TAXONOMY.find((node) => node.name === '数量关系'),
  judgment: XINGCE_TAXONOMY.find((node) => node.name === '判断推理'),
  data_analysis: XINGCE_TAXONOMY.find((node) => node.name === '资料分析')
} as Partial<Record<ExamModule, TaxonomyNode>>;

function keyOf(module: ExamModule, name: string): string {
  return `${module}::${name}`;
}

function collectNames(node: TaxonomyNode, into: Set<string>): void {
  into.add(node.name);
  for (const child of node.children ?? []) collectNames(child, into);
}

export function HomeTopicTree({
  section,
  rows,
  onPractice
}: {
  section: 'xingce' | 'shenlun';
  rows: SubModuleCatalogRow[];
  onPractice: (target: HomeTopicTarget) => void;
}): JSX.Element {
  const modules = section === 'xingce' ? XINGCE_MODULES : SHENLUN_MODULES;
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => {
    try {
      const raw = window.localStorage.getItem(COLLAPSED_STORAGE_KEY);
      if (raw === null || raw === '') return new Set();
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return new Set();
      return new Set(parsed.filter((key): key is string => typeof key === 'string'));
    } catch {
      return new Set();
    }
  });

  useEffect(() => {
    try {
      window.localStorage.setItem(COLLAPSED_STORAGE_KEY, JSON.stringify([...collapsed]));
    } catch {
      // localStorage 不可用时只影响记忆，不影响展开/收起本身
    }
  }, [collapsed]);

  const moduleKey = (module: ExamModule): string => `module:${section}:${module}`;

  const rowMap = useMemo(() => {
    const map = new Map<string, SubModuleCatalogRow>();
    for (const row of rows) map.set(keyOf(row.module, row.subModule), row);
    return map;
  }, [rows]);

  const toggleKey = (key: string): void => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggle = (module: ExamModule): void => toggleKey(moduleKey(module));

  const startNode = (module: ExamModule, node: TaxonomyNode, total: number): void => {
    const leaf = node.children === undefined || node.children.length === 0;
    // 叶子考点始终带上名称；父目录只有 0 题时也带名称，首页会提示「该目录暂无题目」。
    onPractice({ module, subModule: leaf || total === 0 ? node.name : null });
  };

  return (
    <div className="divide-y divide-slate-100 dark:divide-slate-700/60">
      {modules.map((module) => {
        const open = !collapsed.has(moduleKey(module));
        const moduleRows = rows.filter((row) => row.module === module);
        const moduleTotal = moduleRows.reduce((sum, row) => sum + row.total, 0);
        const moduleAnswered = moduleRows.reduce((sum, row) => sum + row.answered, 0);
        const top = TAXONOMY_TOP_BY_MODULE[module];
        const taxonomyChildren = top?.children ?? [];
        const taxonomyNames = new Set<string>();
        collectNames(top ?? { name: '' }, taxonomyNames);
        const extraRows = moduleRows.filter(
          (row) => row.subModule !== '' && !taxonomyNames.has(row.subModule)
        );

        return (
          <div key={module}>
            <div className="flex items-center gap-2 py-2.5">
              <button
                type="button"
                onClick={() => toggle(module)}
                aria-expanded={open}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
              >
                {open ? (
                  <ChevronDown size={14} className="shrink-0 text-[#4775FE]" />
                ) : (
                  <ChevronRight size={14} className="shrink-0 text-[#4775FE]" />
                )}
                <span className="truncate text-sm font-semibold text-slate-800 dark:text-slate-100">
                  {MODULE_LABELS[module] ?? module}
                </span>
              </button>
              <span className="w-24 shrink-0 text-center text-xs text-slate-500 tabular-nums">
                {moduleAnswered}/{moduleTotal}
              </span>
              <span className="w-20 shrink-0" />
            </div>

            {open && (
              <ul className="ml-5 border-l border-slate-200 pl-3 dark:border-slate-700">
                <li className="flex items-center gap-2 py-1.5">
                  <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-slate-700 dark:text-slate-200">
                    全部
                  </span>
                  <span className="w-24 shrink-0 text-center text-xs text-slate-500 tabular-nums">
                    {moduleAnswered}/{moduleTotal}
                  </span>
                  <button
                    type="button"
                    className="w-20 shrink-0 text-right text-xs text-slate-500 transition-colors hover:text-[#4775FE] dark:text-slate-400 dark:hover:text-blue-300"
                    title="开始该模块练习"
                    onClick={() => onPractice({ module, subModule: null })}
                  >
                    去练习 ›
                  </button>
                </li>

                {taxonomyChildren.map((node) => (
                  <TaxonomyRow
                    key={node.name}
                    section={section}
                    module={module}
                    node={node}
                    path={node.name}
                    depth={0}
                    rowMap={rowMap}
                    collapsed={collapsed}
                    onToggleKey={toggleKey}
                    onStartNode={startNode}
                  />
                ))}

                {extraRows.map((row) => (
                  <li key={row.subModule} className="flex items-center gap-2 py-1.5">
                    <span className="min-w-0 flex-1 truncate pl-4 text-[13px] text-slate-600 dark:text-slate-300">
                      {row.subModule}
                    </span>
                    <span className="w-24 shrink-0 text-center text-xs text-slate-500 tabular-nums">
                      {row.answered}/{row.total}
                    </span>
                    <button
                      type="button"
                      className="w-20 shrink-0 text-right text-xs text-slate-500 transition-colors hover:text-[#4775FE] dark:text-slate-400 dark:hover:text-blue-300"
                      title="开始该考点练习"
                      onClick={() => onPractice({ module, subModule: row.subModule })}
                    >
                      去练习 ›
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        );
      })}
    </div>
  );
}

function TaxonomyRow({
  section,
  module,
  node,
  path,
  depth,
  rowMap,
  collapsed,
  onToggleKey,
  onStartNode
}: {
  section: 'xingce' | 'shenlun';
  module: ExamModule;
  node: TaxonomyNode;
  path: string;
  depth: number;
  rowMap: Map<string, SubModuleCatalogRow>;
  collapsed: ReadonlySet<string>;
  onToggleKey: (key: string) => void;
  onStartNode: (module: ExamModule, node: TaxonomyNode, total: number) => void;
}): JSX.Element {
  const hasChildren = node.children !== undefined && node.children.length > 0;
  const key = `node:${section}:${module}:${path}`;
  const open = !collapsed.has(key);

  const stats = useMemo(() => {
    const own = rowMap.get(keyOf(module, node.name));
    let total = own?.total ?? 0;
    let answered = own?.answered ?? 0;
    const visit = (item: TaxonomyNode): void => {
      for (const child of item.children ?? []) {
        const row = rowMap.get(keyOf(module, child.name));
        total += row?.total ?? 0;
        answered += row?.answered ?? 0;
        visit(child);
      }
    };
    visit(node);
    return { total, answered };
  }, [module, node, rowMap]);

  return (
    <li>
      <div className="flex items-center gap-2 py-1.5">
        <span className="flex min-w-0 flex-1 items-center gap-1" style={{ paddingLeft: depth * 14 }}>
          {hasChildren ? (
            <button
              type="button"
              aria-expanded={open}
              onClick={() => onToggleKey(key)}
              className="flex min-w-0 items-center gap-1 text-left"
            >
              {open ? (
                <ChevronDown size={13} className="shrink-0 text-[#4775FE]" />
              ) : (
                <ChevronRight size={13} className="shrink-0 text-[#4775FE]" />
              )}
              <span className="truncate text-[13px] text-slate-700 dark:text-slate-200">{node.name}</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => onStartNode(module, node, stats.total)}
              className="min-w-0 truncate text-left text-[13px] text-slate-600 hover:text-[#4775FE] dark:text-slate-300 dark:hover:text-blue-300"
              title="开始该考点练习"
            >
              {node.name}
            </button>
          )}
        </span>
        <span className="w-24 shrink-0 text-center text-xs text-slate-500 tabular-nums">
          {stats.answered}/{stats.total}
        </span>
        <button
          type="button"
          className="w-20 shrink-0 text-right text-xs text-slate-500 transition-colors hover:text-[#4775FE] dark:text-slate-400 dark:hover:text-blue-300"
          title="开始该考点练习"
          onClick={() => onStartNode(module, node, stats.total)}
        >
          去练习 ›
        </button>
      </div>
      {hasChildren && open && (
        <ul className="ml-4 border-l border-slate-100 pl-2 dark:border-slate-700/60">
          {node.children?.map((child) => (
            <TaxonomyRow
              key={child.name}
              section={section}
              module={module}
              node={child}
              path={`${path}/${child.name}`}
              depth={depth + 1}
              rowMap={rowMap}
              collapsed={collapsed}
              onToggleKey={onToggleKey}
              onStartNode={onStartNode}
            />
          ))}
        </ul>
      )}
    </li>
  );
}
