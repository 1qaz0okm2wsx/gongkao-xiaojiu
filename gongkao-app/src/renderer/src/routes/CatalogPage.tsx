/**
 * routes/CatalogPage.tsx — 考点目录（对标粉笔「考点闯关 / 考点练习」）。
 *
 * 以「模块 + 知识点」为最小考点：展示题量、个人进度（每题取最近一次作答）、正确率与掌握状态，
 * 点击卡片可直接按目标题量 + 出题范围（全部 / 仅未做 / 仅错题）开始该考点的专项练习。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, CircleDashed, Play, RefreshCw, Search, Target, Wand2 } from 'lucide-react';
import { invoke } from '@renderer/lib/ipc';
import { EXAM_MODULE_LABELS, type ExamModule, type SubModuleCatalogRow, type SubModuleStatus } from '@shared/types';
import { SHENLUN_TAXONOMY, XINGCE_TAXONOMY, type TaxonomyNode } from '@shared/fenbiTaxonomy';
import type { AlignmentSuggestion } from '@main/ipc/contract';
import { confirmDialog } from '@renderer/components/common/confirm';
import { useReloadOnContentChange } from '@renderer/lib/contentRefresh';
import { useFocusTrap } from '@renderer/lib/focusTrap';

const STATUS_META: Record<
  SubModuleStatus,
  { label: string; chip: string; dot: string; icon: JSX.Element }
> = {
  weak: {
    label: '薄弱',
    chip: 'border-red-200 bg-red-50 text-red-600 dark:border-red-800 dark:bg-red-900/30 dark:text-red-300',
    dot: 'bg-red-500',
    icon: <AlertTriangle size={12} />
  },
  watch: {
    label: '待关注',
    chip: 'border-amber-200 bg-amber-50 text-amber-600 dark:border-amber-800 dark:bg-amber-900/30 dark:text-amber-300',
    dot: 'bg-amber-400',
    icon: <Target size={12} />
  },
  unpracticed: {
    label: '未练习',
    chip: 'border-slate-200 bg-slate-50 text-slate-500 dark:border-slate-600 dark:bg-slate-700 dark:text-slate-300',
    dot: 'bg-slate-300 dark:bg-slate-500',
    icon: <CircleDashed size={12} />
  },
  good: {
    label: '已掌握',
    chip: 'border-emerald-200 bg-emerald-50 text-emerald-600 dark:border-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-300',
    dot: 'bg-emerald-500',
    icon: <CheckCircle2 size={12} />
  }
};

const STATUS_ORDER: Record<SubModuleStatus, number> = { weak: 0, watch: 1, unpracticed: 2, good: 3 };

const COUNT_OPTIONS = [5, 10, 15, 20] as const;
/** 与主进程 composeConfigSchema 的 totalQuestions 上限保持一致：单次专项最多 500 题 */
const MAX_DRILL_QUESTIONS = 500;
const SCOPE_OPTIONS = [
  { value: 'all', label: '全部题' },
  { value: 'undone', label: '仅未做' },
  { value: 'wrong', label: '仅错题' }
] as const;

function formatWhen(ts: number | null): string {
  if (ts === null) return '还没练过';
  const diff = Date.now() - ts;
  const day = 86_400_000;
  if (diff < day) return '今天练过';
  if (diff < 2 * day) return '昨天练过';
  if (diff < 30 * day) return `${Math.floor(diff / day)} 天前练过`;
  return new Date(ts).toLocaleDateString('zh-CN');
}

/** 考点专项配置弹窗 */
function DrillDialog({
  row,
  onClose,
  onStart
}: {
  row: SubModuleCatalogRow;
  onClose: () => void;
  onStart: (count: number, scope: 'all' | 'undone' | 'wrong') => void;
}): JSX.Element {
  const [count, setCount] = useState<number>(
    Math.min(MAX_DRILL_QUESTIONS, Math.max(1, row.total))
  );
  const [scope, setScope] = useState<'all' | 'undone' | 'wrong'>('all');
  const [busy, setBusy] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(true, dialogRef);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4" onClick={onClose}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="考点专项练习设置"
        className="w-full max-w-md rounded-xl bg-white p-5 shadow-xl dark:bg-slate-800"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between">
          <div>
            <div className="text-xs text-slate-500">{EXAM_MODULE_LABELS[row.module]}</div>
            <h3 className="mt-0.5 text-lg font-semibold">{row.subModule === '' ? '未分类考点' : row.subModule}</h3>
          </div>
          <button type="button" className="btn-ghost px-2 py-1 text-xs" onClick={onClose}>
            关闭
          </button>
        </div>

        <div className="mt-3 grid grid-cols-3 gap-2 text-center text-xs">
          <div className="rounded-lg bg-slate-50 py-2 dark:bg-slate-700/60">
            <div className="text-base font-semibold">{row.total}</div>
            <div className="mt-0.5 text-slate-500">题库题量</div>
          </div>
          <div className="rounded-lg bg-slate-50 py-2 dark:bg-slate-700/60">
            <div className="text-base font-semibold">{row.answered}</div>
            <div className="mt-0.5 text-slate-500">已做</div>
          </div>
          <div className="rounded-lg bg-slate-50 py-2 dark:bg-slate-700/60">
            <div className="text-base font-semibold">
              {row.judged > 0 ? `${Math.round(row.accuracy * 100)}%` : '—'}
            </div>
            <div className="mt-0.5 text-slate-500">正确率</div>
          </div>
        </div>
        {row.answered > 0 && row.judged === 0 && (
          <p className="mt-2 text-[11px] text-slate-400">
            该考点目前只有主观作答（申论草稿），没有客观对错，因此不计正确率。
          </p>
        )}

        <div className="mt-4">
          <div className="mb-1.5 text-xs text-slate-500">出题范围</div>
          <div className="flex gap-2">
            {SCOPE_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() => setScope(opt.value)}
                className={`chip px-3 py-1 ${scope === opt.value ? 'border-[#4775FE] bg-blue-50 text-[#4775FE] dark:bg-blue-900/40' : 'border-slate-300 text-slate-600 dark:border-slate-600 dark:text-slate-300'}`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div className="mt-4">
          <div className="mb-1.5 text-xs text-slate-500">题量</div>
          <div className="grid grid-cols-6 gap-2">
            {COUNT_OPTIONS.map((n) => (
              <button
                key={n}
                type="button"
                onClick={() => setCount(n)}
                className={`rounded-md border py-1.5 text-sm ${count === n ? 'border-[#4775FE] bg-blue-50 font-medium text-[#4775FE] dark:bg-blue-900/40' : 'border-slate-300 text-slate-600 dark:border-slate-600 dark:text-slate-300'}`}
              >
                {n}
              </button>
            ))}
            <button
              type="button"
              onClick={() => setCount(Math.max(1, Math.min(MAX_DRILL_QUESTIONS, row.total)))}
              className={`rounded-md border py-1.5 text-sm ${count === Math.max(1, Math.min(MAX_DRILL_QUESTIONS, row.total)) ? 'border-[#4775FE] bg-blue-50 font-medium text-[#4775FE] dark:bg-blue-900/40' : 'border-slate-300 text-slate-600 dark:border-slate-600 dark:text-slate-300'}`}
            >
              全部
            </button>
          </div>
          {row.total > MAX_DRILL_QUESTIONS && (
            <p className="mt-1.5 text-[11px] text-slate-400">
              该考点共 {row.total} 题，单次最多抽 {MAX_DRILL_QUESTIONS} 题；可重复练习覆盖全部题目。
            </p>
          )}
        </div>

        <div className="mt-5 flex justify-end gap-2">
          <button type="button" className="btn-outline" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn-primary"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              onStart(count, scope);
            }}
          >
            <Play size={14} /> {busy ? '组卷中…' : '开始专项练习'}
          </button>
        </div>
      </div>
    </div>
  );
}

/** 标准考点体系里的一个节点：有子节点时可折叠 */
function TaxonomyNodeItem({ node }: { node: TaxonomyNode }): JSX.Element {
  if (node.children === undefined || node.children.length === 0) {
    return (
      <li className="py-0.5 text-[13px] text-slate-600 dark:text-slate-300">{node.name}</li>
    );
  }
  return (
    <li>
      <details>
        <summary className="cursor-pointer py-0.5 text-[13px] font-medium text-slate-700 dark:text-slate-200">
          {node.name} <span className="text-xs font-normal text-slate-400">({node.children.length})</span>
        </summary>
        <ul className="ml-4 border-l border-slate-200 pl-3 dark:border-slate-700">
          {node.children.map((c) => (
            <TaxonomyNodeItem key={c.name} node={c} />
          ))}
        </ul>
      </details>
    </li>
  );
}

export function CatalogPage(): JSX.Element {
  const navigate = useNavigate();
  const [rows, setRows] = useState<SubModuleCatalogRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [module, setModule] = useState<ExamModule | 'all'>('all');
  const [status, setStatus] = useState<SubModuleStatus | 'all'>('all');
  const [keyword, setKeyword] = useState('');
  /** F19-18：模块分组可折叠（树 + 筛选版式，与首页/错题本知识树一致） */
  const [collapsedModules, setCollapsedModules] = useState<Set<string>>(() => new Set());
  const toggleModuleCollapsed = (key: string): void => {
    setCollapsedModules((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  const [dialogRow, setDialogRow] = useState<SubModuleCatalogRow | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [taxonomyTab, setTaxonomyTab] = useState<'行测' | '申论'>('行测');
  // 知识点整理：扫描题库命名 → 建议对齐到标准考点（用户勾选后才改写）
  const [alignSuggestions, setAlignSuggestions] = useState<AlignmentSuggestion[] | null>(null);
  const [selectedRenames, setSelectedRenames] = useState<ReadonlySet<number>>(new Set());
  const [alignLoading, setAlignLoading] = useState(false);
  const [alignApplying, setAlignApplying] = useState(false);
  const [alignMessage, setAlignMessage] = useState<string | null>(null);
  const [alignMessageTone, setAlignMessageTone] = useState<'success' | 'error' | null>(null);

  const scanAlignments = useCallback(async (): Promise<void> => {
    setAlignLoading(true);
    setAlignMessage(null);
    setAlignMessageTone(null);
    try {
      const res = await invoke('taxonomy:alignSuggestions', {});
      setAlignSuggestions(res.suggestions);
      setSelectedRenames(new Set());
    } catch (e) {
      setAlignMessage(`扫描失败：${e instanceof Error ? e.message : String(e)}`);
      setAlignMessageTone('error');
    } finally {
      setAlignLoading(false);
    }
  }, []);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const res = await invoke('analytics:subModuleCatalog', {});
      setRows(res.rows);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useReloadOnContentChange(load);

  /** 应用勾选的对齐：把题库里的知识点名改写为标准考点名（需用户确认） */
  const applySelected = useCallback(async (): Promise<void> => {
    if (alignSuggestions === null || selectedRenames.size === 0) return;
    const renames = [...selectedRenames]
      .map((i) => alignSuggestions[i])
      .filter((s): s is AlignmentSuggestion => s !== undefined && s.suggestedPath !== null)
      .map((s) => ({
        from: s.current,
        // 题库只存叶子名，层级信息保留在标准考点树里
        to: s.suggestedPath?.[s.suggestedPath.length - 1] ?? s.current,
        // 必须用「当前所在模块」定位源题；suggestedModule 是目标模块
        fromModule: s.currentModule,
        toModule: s.suggestedModule ?? s.currentModule,
        module: s.suggestedModule ?? s.currentModule
      }));
    if (renames.length === 0) return;
    if (
      !(await confirmDialog({
        title: '对齐知识点',
        message: `将把 ${renames.length} 种知识点命名改写为标准考点名。\n\n只改「知识点」字段，不动题干 / 答案 / 作答记录 / 笔记，是否继续？`,
        confirmText: '开始对齐'
      }))
    ) {
      return;
    }
    setAlignApplying(true);
    setAlignMessage(null);
    setAlignMessageTone(null);
    try {
      const res = await invoke('taxonomy:applyAlignment', { renames });
      setAlignMessage(`已对齐 ${res.updated} 道题的知识点命名。`);
      setAlignMessageTone('success');
      const fresh = await invoke('taxonomy:alignSuggestions', {});
      setAlignSuggestions(fresh.suggestions);
      setSelectedRenames(new Set());
      await load();
    } catch (e) {
      setAlignMessage(`对齐失败：${e instanceof Error ? e.message : String(e)}`);
      setAlignMessageTone('error');
    } finally {
      setAlignApplying(false);
    }
  }, [alignSuggestions, selectedRenames, load]);

  /** 按模块分组（保持后端给出的模块顺序），组内按掌握状态排序，薄弱优先 */
  const byModule = useMemo(() => {
    const map = new Map<ExamModule, SubModuleCatalogRow[]>();
    for (const r of rows) {
      const list = map.get(r.module) ?? [];
      list.push(r);
      map.set(r.module, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => {
        const d = STATUS_ORDER[a.status] - STATUS_ORDER[b.status];
        if (d !== 0) return d;
        return b.total - a.total;
      });
    }
    return map;
  }, [rows]);

  const moduleTabs = useMemo(() => {
    return [...byModule.entries()].map(([m, list]) => {
      const total = list.reduce((s, r) => s + r.total, 0);
      const answered = list.reduce((s, r) => s + r.answered, 0);
      const correct = list.reduce((s, r) => s + r.correct, 0);
      return { module: m, posts: list.length, total, answered, accuracy: answered > 0 ? correct / answered : 0 };
    });
  }, [byModule]);

  const visible = useMemo(() => {
    return rows.filter((r) => {
      if (module !== 'all' && r.module !== module) return false;
      if (status !== 'all' && r.status !== status) return false;
      if (keyword.trim() !== '') {
        const k = keyword.trim().toLowerCase();
        const name = (r.subModule === '' ? '未分类' : r.subModule).toLowerCase();
        if (!name.includes(k)) return false;
      }
      return true;
    });
  }, [rows, module, status, keyword]);

  const summary = useMemo(() => {
    const practiced = rows.filter((r) => r.answered > 0);
    const weak = rows.filter((r) => r.status === 'weak').length;
    const judged = rows.reduce((s, r) => s + r.judged, 0);
    const correct = rows.reduce((s, r) => s + r.correct, 0);
    return {
      posts: rows.length,
      practiced: practiced.length,
      weak,
      // 与单行卡片同口径：正确率分母是「有客观判分的作答」，只有主观草稿时显示 —
      accuracy: judged > 0 ? correct / judged : 0
    };
  }, [rows]);

  const start = async (row: SubModuleCatalogRow, count: number, scope: 'all' | 'undone' | 'wrong'): Promise<void> => {
    setStartError(null);
    try {
      const res = await invoke('paper:composeAndStart', {
        mode: 'sub_module',
        module: row.module,
        subModule: row.subModule,
        totalQuestions: count,
        scope,
        // 考点专项以「练会这个考点」为目标，不做避重（否则小考点会抽不到题）
        excludeRecentDays: 0
      });
      if (res.warnings.length > 0) {
        const proceed = await confirmDialog({
          title: '组卷提示',
          message: `${res.warnings.join('\n')}\n\n是否仍按当前结果开始练习？`,
          confirmText: '开始练习',
          cancelText: '返回调整'
        });
        if (!proceed) {
          await invoke('session:delete', { ids: [res.sessionId] }).catch(() => undefined);
          return;
        }
      }
      setDialogRow(null);
      navigate(`/practice/${res.sessionId}`);
    } catch (e) {
      setStartError(e instanceof Error ? e.message : String(e));
      setDialogRow(null);
    }
  };

  return (
    <div className="mx-auto max-w-6xl space-y-4 p-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">考点目录</h1>
          <p className="mt-1 text-sm text-slate-500">
            按「模块 → 知识点」逐个攻克。进度按每题最近一次作答统计，重复刷同一题不会虚增进度。
          </p>
        </div>
        <div className="flex items-center gap-3 text-xs text-slate-500">
          <span>考点 {summary.posts}</span>
          <span>已练 {summary.practiced}</span>
          <span className={summary.weak > 0 ? 'text-red-500' : ''}>薄弱 {summary.weak}</span>
          <span>总正确率 {summary.accuracy > 0 ? `${Math.round(summary.accuracy * 100)}%` : '—'}</span>
          <button type="button" className="btn-ghost px-2 py-1" onClick={() => void load()} title="刷新">
            <RefreshCw size={14} />
          </button>
        </div>
      </header>

      {error !== null && (
        <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-300">
          加载失败：{error}
        </div>
      )}
      {startError !== null && (
        <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-300">
          无法开始练习：{startError}
        </div>
      )}

      {/* 模块切换（对标粉笔题库页的模块分栏） */}
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => setModule('all')}
          className={`chip px-3 py-1.5 ${module === 'all' ? 'border-[#4775FE] bg-blue-50 font-medium text-[#4775FE] dark:bg-blue-900/40' : 'border-slate-300 text-slate-600 dark:border-slate-600 dark:text-slate-300'}`}
        >
          全部模块
        </button>
        {moduleTabs.map((t) => (
          <button
            key={t.module}
            type="button"
            onClick={() => setModule(t.module)}
            className={`chip px-3 py-1.5 ${module === t.module ? 'border-[#4775FE] bg-blue-50 font-medium text-[#4775FE] dark:bg-blue-900/40' : 'border-slate-300 text-slate-600 dark:border-slate-600 dark:text-slate-300'}`}
          >
            {EXAM_MODULE_LABELS[t.module]}
            <span className="ml-1.5 text-[10px] text-slate-400">{t.posts}</span>
          </button>
        ))}
      </div>

      {/* 状态筛选 + 搜索 */}
      <div className="flex flex-wrap items-center gap-2">
        {(['all', 'weak', 'watch', 'unpracticed', 'good'] as const).map((s) => (
          <button
            key={s}
            type="button"
            onClick={() => setStatus(s)}
            className={`chip px-2.5 py-1 ${status === s ? 'border-[#4775FE] bg-blue-50 text-[#4775FE] dark:bg-blue-900/40' : 'border-slate-300 text-slate-600 dark:border-slate-600 dark:text-slate-300'}`}
          >
            {s === 'all' ? '全部状态' : STATUS_META[s].label}
          </button>
        ))}
        <div className="relative ml-auto">
          <Search size={14} className="pointer-events-none absolute left-2.5 top-2 text-slate-400" />
          <input
            className="input w-56 pl-8"
            placeholder="搜索知识点"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
          />
        </div>
      </div>

      {loading ? (
        <div className="p-10 text-center text-sm text-slate-500">加载考点数据…</div>
      ) : rows.length === 0 ? (
        <div className="card p-10 text-center text-sm text-slate-500">
          还没有可用的考点。请确认 历年试卷/题库 目录存在后重新加载，
          题目会自动从文件夹读取并按知识点归类成考点。
          <div className="mt-4">
            <button type="button" className="btn-primary" onClick={() => window.location.reload()}>
              重新加载
            </button>
          </div>
        </div>
      ) : visible.length === 0 ? (
        <div className="card p-10 text-center text-sm text-slate-500">当前筛选条件下没有考点。</div>
      ) : (
        <div className="space-y-2">
          {[...new Set(visible.map((r) => r.module))].map((m) => {
            const list = visible.filter((r) => r.module === m);
            const moduleCollapsed = collapsedModules.has(m);
            return (
              <section key={m} className="card overflow-hidden p-0">
                <button
                  type="button"
                  className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-slate-50 dark:hover:bg-slate-800/50"
                  aria-expanded={!moduleCollapsed}
                  onClick={() => toggleModuleCollapsed(m)}
                >
                  {moduleCollapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
                  <h2 className="text-sm font-semibold">{EXAM_MODULE_LABELS[m]}</h2>
                  <span className="text-xs text-slate-400">{list.length} 个考点</span>
                </button>
                {!moduleCollapsed && (
                  <div className="divide-y divide-slate-100 border-t border-slate-100 dark:divide-slate-700 dark:border-slate-700">
                    {list.map((r) => {
                      const meta = STATUS_META[r.status];
                      const pct = r.total > 0 ? Math.round((r.answered / r.total) * 100) : 0;
                      return (
                        <div
                          key={`${r.module}::${r.subModule}`}
                          className="flex flex-wrap items-center gap-2 px-3 py-2 hover:bg-slate-50 dark:hover:bg-slate-800/40"
                        >
                          <button
                            type="button"
                            className="min-w-0 flex-1 text-left"
                            onClick={() => setDialogRow(r)}
                            title="开始该考点的专项练习"
                          >
                            <div className="truncate text-sm font-medium">
                              {r.subModule === '' ? '未分类考点' : r.subModule}
                            </div>
                            <div className="text-xs text-slate-400">{formatWhen(r.lastAnsweredAt)}</div>
                          </button>
                          <span className={`chip shrink-0 gap-1 px-2 py-0.5 ${meta.chip}`}>
                            {meta.icon}
                            {meta.label}
                          </span>
                          <div className="flex w-28 items-center gap-2">
                            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-700">
                              <div
                                className={`h-full rounded-full ${r.status === 'weak' ? 'bg-red-400' : r.status === 'good' ? 'bg-emerald-500' : 'bg-[#4775FE]'}`}
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                            <span className="shrink-0 text-xs text-slate-500">
                              {r.answered}/{r.total}
                            </span>
                          </div>
                          <span className="w-20 text-right text-xs text-slate-500">
                            正确率{' '}
                            <span
                              className={
                                r.judged === 0
                                  ? 'text-slate-400'
                                  : r.accuracy < 0.6
                                    ? 'font-semibold text-red-500'
                                    : r.accuracy < 0.75
                                      ? 'font-semibold text-amber-500'
                                      : 'font-semibold text-emerald-600'
                              }
                            >
                              {r.judged > 0 ? `${Math.round(r.accuracy * 100)}%` : '—'}
                            </span>
                          </span>
                          <button
                            type="button"
                            className="btn-primary px-2.5 py-1 text-xs"
                            onClick={() => setDialogRow(r)}
                          >
                            <Play size={12} /> 专项练习
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}

      {/* 标准考点体系 + 知识点整理（把参考树变成可执行的对齐工具） */}
      <section className="card p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">标准考点体系 · 知识点整理</h2>
          <div className="flex items-center gap-2">
            {(['行测', '申论'] as const).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setTaxonomyTab(t)}
                className={`chip px-3 py-1 ${taxonomyTab === t ? 'border-[#4775FE] bg-blue-50 font-medium text-[#4775FE] dark:bg-blue-900/40' : 'border-slate-300 text-slate-600 dark:border-slate-600 dark:text-slate-300'}`}
              >
                {t}
              </button>
            ))}
            <button
              type="button"
              className="btn-outline px-3 py-1 text-xs"
              disabled={alignLoading}
              onClick={() => void scanAlignments()}
            >
              <Wand2 size={13} className="mr-1 inline" />
              {alignLoading ? '扫描中…' : '扫描题库命名'}
            </button>
          </div>
        </div>
        <p className="mt-1 text-xs text-slate-500">
          通行公考考点层级（{taxonomyTab === '行测' ? '六大模块，四级' : '三种能力，三级'}），点节点名展开。
          下方可扫描你题库里现有的「知识点」命名，建议如何对齐到标准考点——
          <span className="font-medium text-amber-600 dark:text-amber-400">只建议，需你勾选确认后才改写</span>。
        </p>

        {/* 对齐建议表 */}
        {alignSuggestions !== null && (
          <div className="mt-3 rounded-lg border border-slate-200 dark:border-slate-600">
            {alignSuggestions.length === 0 ? (
              <p className="px-3 py-4 text-xs text-slate-500">
                题库里还没有填写知识点的题目，或已全部符合标准命名。
              </p>
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-3 py-2 dark:border-slate-600">
                  <span className="text-xs text-slate-500">
                    共 {alignSuggestions.length} 种命名，其中{' '}
                    <b className="text-slate-700 dark:text-slate-200">
                      {alignSuggestions.filter((s) => s.suggestedPath !== null).length}
                    </b>{' '}
                    种可对齐；已选 <b className="text-[#4775FE]">{selectedRenames.size}</b> 项
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      className="btn-ghost px-2 py-1 text-xs"
                      onClick={() =>
                        setSelectedRenames(
                          new Set(
                            alignSuggestions
                              .map((s, i) => ({ s, i }))
                              .filter(({ s }) => s.suggestedPath !== null && s.confidence >= 0.8)
                              .map(({ i }) => i)
                          )
                        )
                      }
                    >
                      选中高置信度
                    </button>
                    <button
                      type="button"
                      className="btn-ghost px-2 py-1 text-xs"
                      onClick={() => setSelectedRenames(new Set())}
                    >
                      清空
                    </button>
                    <button
                      type="button"
                      className="btn-primary px-3 py-1 text-xs"
                      disabled={selectedRenames.size === 0 || alignApplying}
                      onClick={() => void applySelected()}
                    >
                      {alignApplying ? '应用中…' : `应用对齐（${selectedRenames.size}）`}
                    </button>
                  </div>
                </div>
                <ul className="max-h-72 divide-y divide-slate-100 overflow-auto dark:divide-slate-700/60">
                  {alignSuggestions.map((s, i) => {
                    const canApply = s.suggestedPath !== null;
                    const checked = selectedRenames.has(i);
                    return (
                      <li key={`${s.current}-${i}`} className="flex items-center gap-2 px-3 py-2 text-xs">
                        <input
                          type="checkbox"
                          className="accent-[#4775FE]"
                          disabled={!canApply}
                          checked={checked}
                          onChange={(e) => {
                            setSelectedRenames((prev) => {
                              const next = new Set(prev);
                              if (e.target.checked) next.add(i);
                              else next.delete(i);
                              return next;
                            });
                          }}
                        />
                        <span className="w-32 shrink-0 truncate font-medium" title={s.current}>
                          {s.current}
                        </span>
                        <span className="w-16 shrink-0 text-slate-400">{s.questionCount} 题</span>
                        <span className="shrink-0 text-slate-300">→</span>
                        {canApply ? (
                          <span
                            className="min-w-0 flex-1 truncate text-[#4775FE] dark:text-blue-300"
                            title={s.suggestedPath?.join(' / ')}
                          >
                            {(s.suggestedPath ?? []).slice(1).join(' / ') || (s.suggestedPath ?? [])[0]}
                          </span>
                        ) : (
                          <span className="min-w-0 flex-1 truncate text-slate-400">无匹配（保持原样）</span>
                        )}
                        <span
                          className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${
                            s.reason === 'exact'
                              ? 'bg-emerald-50 text-emerald-600 dark:bg-emerald-900/30 dark:text-emerald-300'
                              : s.reason === 'contains'
                                ? 'bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-300'
                                : s.reason === 'similar'
                                  ? 'bg-amber-50 text-amber-600 dark:bg-amber-900/30 dark:text-amber-300'
                                  : 'bg-slate-100 text-slate-400 dark:bg-slate-700'
                          }`}
                        >
                          {s.reason === 'exact'
                            ? '同名'
                            : s.reason === 'contains'
                              ? '包含'
                              : s.reason === 'similar'
                                ? '近似'
                                : '无'}{' '}
                          {s.reason !== 'none' ? `${Math.round(s.confidence * 100)}%` : ''}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
          </div>
        )}
        {alignMessage !== null && (
          <p
            role={alignMessageTone === 'error' ? 'alert' : 'status'}
            className={`mt-2 text-xs ${
              alignMessageTone === 'error'
                ? 'text-red-600 dark:text-red-400'
                : 'text-emerald-600 dark:text-emerald-400'
            }`}
          >
            {alignMessage}
          </p>
        )}

        <ul className="mt-3 columns-2 gap-6 lg:columns-3">
          {(taxonomyTab === '行测' ? XINGCE_TAXONOMY : SHENLUN_TAXONOMY).map((n) => (
            <TaxonomyNodeItem key={n.name} node={n} />
          ))}
        </ul>
      </section>

      {dialogRow !== null && (
        <DrillDialog
          row={dialogRow}
          onClose={() => setDialogRow(null)}
          onStart={(count, scope) => void start(dialogRow, count, scope)}
        />
      )}
    </div>
  );
}
