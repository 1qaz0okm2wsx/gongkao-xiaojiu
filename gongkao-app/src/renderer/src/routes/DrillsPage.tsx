/**
 * routes/DrillsPage.tsx — 专题练习（粉笔式「模块 → 知识点」两级目录 + 随机组卷）。
 *
 * - 题量与已做量来自数据库真实统计（analytics:subModuleCatalog）；
 * - 可同时勾选多个知识点并分别设置题量，按考点分配后在各自范围内种子随机抽取；
 * - 支持年份 / 难度 / 地区 / 图片题 / 避重 / 未做 / 错题等筛选；
 * - 生成的练习写入 practice_sessions（mode=special_drill），可在历史里继续。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  Play,
  RefreshCw,
  Search,
  Sparkles
} from 'lucide-react';
import { invoke } from '@renderer/lib/ipc';
import { confirmDialog } from '@renderer/components/common/confirm';
import { useReloadOnContentChange } from '@renderer/lib/contentRefresh';
import type {
  ExamModule,
  PaperSourceSummary,
  PracticeSessionSummary,
  SubModuleCatalogRow
} from '@shared/types';
import { EXAM_MODULE_LABELS, EXAM_MODULES } from '@shared/types';

const DIFFICULTY_LABELS: Record<number, string> = {
  1: '1 很易',
  2: '2 较易',
  3: '3 中等',
  4: '4 较难',
  5: '5 很难'
};

/** 每个模块默认抽 15 题（粉笔模块练习的常用题量） */
const DEFAULT_MODULE_QUESTIONS = 15;

function keyOf(row: Pick<SubModuleCatalogRow, 'module' | 'subModule'>): string {
  return `${row.module}::${row.subModule}`;
}

export function DrillsPage(): JSX.Element {
  const navigate = useNavigate();
  const [rows, setRows] = useState<SubModuleCatalogRow[]>([]);
  const [regions, setRegions] = useState<string[]>([]);
  const [sessions, setSessions] = useState<PracticeSessionSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [module, setModule] = useState<ExamModule | 'all'>('all');
  const [keyword, setKeyword] = useState('');
  const [expanded, setExpanded] = useState<ReadonlySet<ExamModule>>(new Set(EXAM_MODULES));
  const [selected, setSelected] = useState<ReadonlyMap<string, number>>(new Map());

  const [scope, setScope] = useState<'all' | 'undone' | 'wrong'>('all');
  const [yearFrom, setYearFrom] = useState('');
  const [yearTo, setYearTo] = useState('');
  const [difficultyMin, setDifficultyMin] = useState(1);
  const [difficultyMax, setDifficultyMax] = useState(5);
  const [region, setRegion] = useState('');
  const [avoidDays, setAvoidDays] = useState(0);
  const [seed, setSeed] = useState('');
  const [studyMode, setStudyMode] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const [catalog, sources, list] = await Promise.all([
        invoke('analytics:subModuleCatalog', {}),
        invoke('paper:listSources', {}),
        invoke('session:list', { page: 1, pageSize: 6, kind: 'drill' })
      ]);
      setRows(Array.isArray(catalog?.rows) ? catalog.rows : []);
      const papers: PaperSourceSummary[] = Array.isArray(sources?.papers) ? sources.papers : [];
      setRegions([...new Set(papers.map((p) => p.region).filter((r) => r !== ''))].sort((a, b) => a.localeCompare(b, 'zh-CN')));
      setSessions(Array.isArray(list?.items) ? list.items : []);
      setError(null);
    } catch (e) {
      setRows([]);
      setError(`加载专题目录失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useReloadOnContentChange(load);

  const visibleRows = useMemo(() => {
    const k = keyword.trim();
    return rows.filter((row) => {
      if (module !== 'all' && row.module !== module) return false;
      if (k !== '' && !row.subModule.includes(k)) return false;
      return true;
    });
  }, [rows, module, keyword]);

  const byModule = useMemo(() => {
    const map = new Map<ExamModule, SubModuleCatalogRow[]>();
    for (const row of visibleRows) {
      const list = map.get(row.module) ?? [];
      list.push(row);
      map.set(row.module, list);
    }
    return map;
  }, [visibleRows]);

  const selectedRows = useMemo(
    () => rows.filter((row) => selected.has(keyOf(row))),
    [rows, selected]
  );
  const selectedTotal = useMemo(
    () =>
      selectedRows.reduce(
        (sum, row) => sum + (selected.get(keyOf(row)) ?? 0),
        0
      ),
    [selectedRows, selected]
  );

  /** 同一模块内已选知识点共同分配 15 题（题量不足时按实际容量）；用户手动改数字后不再强制 */
  const rebalanceModule = (next: Map<string, number>, targetModule: ExamModule): void => {
    const selectedRowsInModule = rows.filter(
      (row) => row.module === targetModule && next.has(keyOf(row))
    );
    if (selectedRowsInModule.length === 0) return;
    for (const row of selectedRowsInModule) next.set(keyOf(row), 0);
    const capacity = selectedRowsInModule.reduce(
      (sum, row) => sum + Math.min(100, Math.max(0, row.total)),
      0
    );
    let remaining = Math.min(DEFAULT_MODULE_QUESTIONS, capacity);
    let guard = 0;
    while (remaining > 0 && guard < 10000) {
      guard += 1;
      let progressed = false;
      for (const row of selectedRowsInModule) {
        if (remaining <= 0) break;
        const key = keyOf(row);
        const current = next.get(key) ?? 0;
        if (current >= Math.min(100, row.total)) continue;
        next.set(key, current + 1);
        remaining -= 1;
        progressed = true;
      }
      if (!progressed) break;
    }
    // 空考点不保留 0 题选择
    for (const row of selectedRowsInModule) {
      if ((next.get(keyOf(row)) ?? 0) <= 0) next.delete(keyOf(row));
    }
  };

  const toggleRow = (row: SubModuleCatalogRow): void => {
    setSelected((prev) => {
      const next = new Map(prev);
      const key = keyOf(row);
      if (next.has(key)) next.delete(key);
      else next.set(key, DEFAULT_MODULE_QUESTIONS);
      rebalanceModule(next, row.module);
      return next;
    });
  };

  const setCount = (row: SubModuleCatalogRow, value: number): void => {
    setSelected((prev) => {
      const next = new Map(prev);
      next.set(keyOf(row), Math.max(1, Math.min(100, value)));
      return next;
    });
  };

  const selectModule = (list: SubModuleCatalogRow[]): void => {
    const targetModule = list[0]?.module;
    if (targetModule === undefined) return;
    setSelected((prev) => {
      const next = new Map(prev);
      for (const row of list) {
        if (!next.has(keyOf(row))) next.set(keyOf(row), DEFAULT_MODULE_QUESTIONS);
      }
      rebalanceModule(next, targetModule);
      return next;
    });
  };

  const start = async (): Promise<void> => {
    if (selectedRows.length === 0) {
      setError('请先勾选至少一个知识点');
      return;
    }
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const seedText = seed.trim();
      const seedValue = seedText === '' ? undefined : Number(seedText);
      if (seedValue !== undefined && (!Number.isInteger(seedValue) || seedText.startsWith('-'))) {
        throw new Error('随机种子必须是非负整数');
      }
      const yearFromValue = yearFrom.trim() === '' ? undefined : Number(yearFrom);
      const yearToValue = yearTo.trim() === '' ? undefined : Number(yearTo);
      if (
        (yearFromValue !== undefined && !Number.isInteger(yearFromValue)) ||
        (yearToValue !== undefined && !Number.isInteger(yearToValue))
      ) {
        throw new Error('年份必须是整数');
      }
      if (
        yearFromValue !== undefined &&
        yearToValue !== undefined &&
        yearFromValue > yearToValue
      ) {
        throw new Error('起始年份不能晚于结束年份');
      }
      const res = await invoke('paper:composeAndStart', {
        mode: 'topic',
        targets: selectedRows.map((row) => ({
          module: row.module,
          subModule: row.subModule,
          count: selected.get(keyOf(row)) ?? DEFAULT_MODULE_QUESTIONS
        })),
        scope,
        ...(yearFromValue === undefined ? {} : { yearFrom: yearFromValue }),
        ...(yearToValue === undefined ? {} : { yearTo: yearToValue }),
        difficultyMin,
        difficultyMax,
        ...(region === '' ? {} : { regions: [region] }),
        excludeRecentDays: avoidDays,
        ...(seedValue === undefined ? {} : { seed: seedValue }),
        studyMode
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
      navigate(`/practice/${res.sessionId}`);
    } catch (e) {
      setError(`无法开始专题练习：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-6xl space-y-4 p-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">专题练习</h1>
          <p className="mt-1 text-sm text-slate-500">
            按「模块 → 知识点」选择范围，系统在范围内随机抽题（同一随机种子可复现）。
            每个模块默认抽 {DEFAULT_MODULE_QUESTIONS} 题，可在已选知识点之间自动分配。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" className="btn-ghost px-2 py-1" onClick={() => void load()}>
            <RefreshCw size={14} /> 刷新
          </button>
          <span className="text-xs text-slate-500">
            已选 {selectedRows.length} 个考点 · {selectedTotal} 题
          </span>
        </div>
      </header>

      {error !== null && (
        <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-300">
          {error}
        </div>
      )}
      {message !== null && <p className="text-sm text-green-600">{message}</p>}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
        <section className="card overflow-hidden">
          <div className="flex flex-wrap items-center gap-2 border-b border-slate-100 p-3 dark:border-slate-700/60">
            <button
              type="button"
              className={`chip px-3 py-1 ${module === 'all' ? 'border-[#4775FE] bg-blue-50 text-[#4775FE]' : 'border-slate-300 text-slate-600'}`}
              onClick={() => setModule('all')}
            >
              全部模块
            </button>
            {EXAM_MODULES.map((m) => {
              const list = rows.filter((row) => row.module === m);
              if (list.length === 0) return null;
              return (
                <button
                  key={m}
                  type="button"
                  className={`chip px-3 py-1 ${module === m ? 'border-[#4775FE] bg-blue-50 text-[#4775FE]' : 'border-slate-300 text-slate-600'}`}
                  onClick={() => setModule(m)}
                >
                  {EXAM_MODULE_LABELS[m]}
                  <span className="ml-1 text-[10px] text-slate-400">{list.length}</span>
                </button>
              );
            })}
            <div className="relative ml-auto">
              <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
              <input
                className="input w-56 pl-8"
                placeholder="搜索知识点"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
              />
            </div>
          </div>

          {loading ? (
            <p className="p-10 text-center text-sm text-slate-500">加载考点目录…</p>
          ) : byModule.size === 0 ? (
            <p className="p-10 text-center text-sm text-slate-500">
              专题题库暂无题目。历年试卷的题目只在「历年试卷」中按卷练习；导入非试卷的专题题后会显示在这里。
            </p>
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-slate-700/60">
              {[...byModule.entries()].map(([m, list]) => {
                const total = list.reduce((sum, row) => sum + row.total, 0);
                const answered = list.reduce((sum, row) => sum + row.answered, 0);
                const isOpen = expanded.has(m);
                return (
                  <div key={m}>
                    <div className="flex items-center gap-2 bg-slate-50/70 px-3 py-2 dark:bg-slate-700/30">
                      <button
                        type="button"
                        className="flex min-w-0 flex-1 items-center gap-2 text-left"
                        onClick={() =>
                          setExpanded((prev) => {
                            const next = new Set(prev);
                            if (next.has(m)) next.delete(m);
                            else next.add(m);
                            return next;
                          })
                        }
                      >
                        {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        <span className="text-sm font-medium">{EXAM_MODULE_LABELS[m]}</span>
                        <span className="text-xs text-slate-400">
                          {list.length} 个知识点 · {total} 题 · 已做 {Math.min(answered, total)}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="btn-ghost px-2 py-0.5 text-xs"
                        onClick={() => selectModule(list)}
                      >
                        全选本模块（自动分配 {DEFAULT_MODULE_QUESTIONS} 题）
                      </button>
                    </div>
                    {isOpen && (
                      <ul className="divide-y divide-slate-100 dark:divide-slate-700/60">
                        {list.map((row) => {
                          const key = keyOf(row);
                          const checked = selected.has(key);
                          return (
                            <li key={key} className="flex items-center gap-3 px-4 py-2">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleRow(row)}
                                aria-label={`选择 ${row.subModule}`}
                              />
                              <div className="min-w-0 flex-1">
                                <div className="truncate text-sm text-slate-700 dark:text-slate-200">
                                  {row.subModule === '' ? '未分类' : row.subModule}
                                </div>
                                <div className="text-[11px] text-slate-400">
                                  题库 {row.total} 题 · 已做 {Math.min(row.answered, row.total)}
                                  {row.judged > 0 ? ` · 正确率 ${Math.round(row.accuracy * 100)}%` : ' · 暂无客观判分'}
                                </div>
                              </div>
                              {checked && (
                                <label className="flex items-center gap-1 text-xs text-slate-500">
                                  抽
                                  <input
                                    type="number"
                                    className="input w-16 py-1 text-xs"
                                    min={1}
                                    max={100}
                                    value={selected.get(key) ?? DEFAULT_MODULE_QUESTIONS}
                                    onChange={(e) => setCount(row, Number.parseInt(e.target.value, 10) || 1)}
                                  />
                                  题
                                </label>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <section className="card space-y-3 self-start p-4">
          <h2 className="text-sm font-semibold">练习设置</h2>
          <div className="space-y-2 text-sm">
            <label className="flex items-center justify-between gap-2">
              <span className="text-slate-500">出题范围</span>
              <select className="input w-32" value={scope} onChange={(e) => setScope(e.target.value as typeof scope)}>
                <option value="all">全部题</option>
                <option value="undone">仅未做</option>
                <option value="wrong">仅错题</option>
              </select>
            </label>
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-500">年份</span>
              <div className="flex items-center gap-1">
                <input className="input w-20" placeholder="起" value={yearFrom} onChange={(e) => setYearFrom(e.target.value)} />
                <span className="text-slate-400">-</span>
                <input className="input w-20" placeholder="止" value={yearTo} onChange={(e) => setYearTo(e.target.value)} />
              </div>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-500">难度</span>
              <div className="flex items-center gap-1">
                <select className="input w-24" value={difficultyMin} onChange={(e) => setDifficultyMin(Number(e.target.value))}>
                  {[1, 2, 3, 4, 5].map((n) => (
                    <option key={n} value={n}>{DIFFICULTY_LABELS[n]}</option>
                  ))}
                </select>
                <span className="text-slate-400">-</span>
                <select className="input w-24" value={difficultyMax} onChange={(e) => setDifficultyMax(Number(e.target.value))}>
                  {[1, 2, 3, 4, 5].map((n) => (
                    <option key={n} value={n}>{DIFFICULTY_LABELS[n]}</option>
                  ))}
                </select>
              </div>
            </div>
            <label className="flex items-center justify-between gap-2">
              <span className="text-slate-500">地区</span>
              <select className="input w-32" value={region} onChange={(e) => setRegion(e.target.value)}>
                <option value="">不限</option>
                {regions.map((r) => (
                  <option key={r} value={r}>{r}</option>
                ))}
              </select>
            </label>
            <label className="flex items-center justify-between gap-2">
              <span className="text-slate-500">避做最近</span>
              <select className="input w-32" value={avoidDays} onChange={(e) => setAvoidDays(Number(e.target.value))}>
                <option value={0}>不避重</option>
                <option value={3}>3 天</option>
                <option value={7}>7 天</option>
                <option value={30}>30 天</option>
              </select>
            </label>
            <label className="flex items-center gap-2 text-slate-600 dark:text-slate-300">
              <input type="checkbox" checked={studyMode} onChange={(e) => setStudyMode(e.target.checked)} />
              背题模式（直接看答案，不判分）
            </label>
            <label className="flex items-center justify-between gap-2">
              <span className="text-slate-500">随机种子</span>
              <input
                className="input w-32"
                placeholder="可选，复现用"
                value={seed}
                onChange={(e) => setSeed(e.target.value)}
              />
            </label>
          </div>
          <button
            type="button"
            className="btn-primary w-full"
            disabled={busy || selectedRows.length === 0}
            onClick={() => void start()}
          >
            <Sparkles size={14} /> {busy ? '组卷中…' : `开始练习（${selectedTotal} 题）`}
          </button>
          <p className="text-[11px] leading-5 text-slate-400">
            按考点分配题量后在每个考点内随机抽取；某个考点题量不足会明确提示，不用其他考点凑数。
          </p>
        </section>
      </div>

      <section className="card p-4">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold">最近专题练习</h2>
          <button type="button" className="btn-ghost px-2 py-1 text-xs" onClick={() => navigate('/history')}>
            全部记录
          </button>
        </div>
        {sessions.length === 0 ? (
          <p className="mt-2 text-xs text-slate-400">还没有练习记录。</p>
        ) : (
          <ul className="mt-2 divide-y divide-slate-100 text-sm dark:divide-slate-700/60">
            {sessions.map((session) => (
              <li key={session.id} className="flex items-center gap-2 py-2">
                <BookOpen size={14} className="text-slate-400" />
                <span className="min-w-0 flex-1 truncate">{session.title}</span>
                <span className="text-xs text-slate-400">
                  {session.answeredCount}/{session.totalQuestions} 题
                </span>
                <button
                  type="button"
                  className="btn-outline px-2 py-0.5 text-xs"
                  onClick={() => navigate(`/practice/${session.id}`)}
                >
                  <Play size={12} /> 继续
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
