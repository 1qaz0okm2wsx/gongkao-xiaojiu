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
  DrillStatus,
  ExamModule,
  PaperSourceSummary,
  PracticeSessionSummary,
  QuestionSummary,
  SpecialDrill,
  SubModuleCatalogRow
} from '@shared/types';
import { EXAM_MODULE_LABELS, EXAM_MODULES } from '@shared/types';
import { DRILL_MAX_QUESTIONS, DRILL_MIN_QUESTIONS } from '@shared/constants';

const DRILL_STATUS_LABELS: Record<DrillStatus, string> = {
  pending: '待开始',
  in_progress: '进行中',
  completed: '已完成'
};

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

  // F-1：drill:* 6 个通道原先在渲染层零调用 —— 在隐藏的专题练习页内补齐「专题选题（规则 / AI 优化）」
  // 记录管理面板（不新增导航入口，符合 2026-12-02 隐藏路由口径）。
  const [drills, setDrills] = useState<SpecialDrill[]>([]);
  const [genModule, setGenModule] = useState<ExamModule>('verbal');
  const [genCount, setGenCount] = useState(15);
  const [genUseAi, setGenUseAi] = useState(false);
  const [genScope, setGenScope] = useState<'all' | 'undone' | 'wrong'>('all');
  const [drillBusy, setDrillBusy] = useState(false);
  const [drillNotice, setDrillNotice] = useState<string | null>(null);
  const [drillError, setDrillError] = useState<string | null>(null);
  const [expandedDrill, setExpandedDrill] = useState<string | null>(null);
  const [drillQuestions, setDrillQuestions] = useState<Record<string, QuestionSummary[]>>({});

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const [catalog, sources, list, drillRes] = await Promise.all([
        invoke('analytics:subModuleCatalog', {}),
        invoke('paper:listSources', {}),
        invoke('session:list', { page: 1, pageSize: 6, kind: 'drill', hideEmpty: true }),
        invoke('drill:list', {})
      ]);
      setRows(Array.isArray(catalog?.rows) ? catalog.rows : []);
      const papers: PaperSourceSummary[] = Array.isArray(sources?.papers) ? sources.papers : [];
      setRegions([...new Set(papers.map((p) => p.region).filter((r) => r !== ''))].sort((a, b) => a.localeCompare(b, 'zh-CN')));
      setSessions(Array.isArray(list?.items) ? list.items : []);
      setDrills(Array.isArray(drillRes?.drills) ? drillRes.drills : []);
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
        ...(seedValue === undefined ? {} : { seed: seedValue })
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

  const refreshDrills = async (): Promise<void> => {
    try {
      const res = await invoke('drill:list', {});
      setDrills(Array.isArray(res.drills) ? res.drills : []);
    } catch (e) {
      setDrillError(e instanceof Error ? e.message : String(e));
    }
  };

  const generateDrillNow = async (): Promise<void> => {
    if (drillBusy) return;
    const count = Math.max(DRILL_MIN_QUESTIONS, Math.min(DRILL_MAX_QUESTIONS, Math.round(Number(genCount) || 0)));
    setDrillBusy(true);
    setDrillError(null);
    setDrillNotice(null);
    try {
      const res = await invoke('drill:generate', {
        targetModule: genModule,
        count,
        useAi: genUseAi,
        answerScope: genScope
      });
      const warningText = res.warnings.length > 0 ? `提示：${res.warnings.join('；')}` : '';
      setDrillNotice(
        `已生成「${res.drill.title}」（${res.drill.questionIds.length} 题${res.drill.generatedBy === 'ai' ? '，AI 选题' : '，规则选题'}）。${warningText}`
      );
      await refreshDrills();
    } catch (e) {
      setDrillError(`生成专题失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setDrillBusy(false);
    }
  };

  const toggleDrillDetail = async (id: string): Promise<void> => {
    if (expandedDrill === id) {
      setExpandedDrill(null);
      return;
    }
    setExpandedDrill(id);
    setDrillError(null);
    try {
      const res = await invoke('drill:get', { id });
      setDrillQuestions((prev) => ({ ...prev, [id]: res.questions }));
    } catch (e) {
      setDrillError(`读取专题题目失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const startDrill = async (id: string): Promise<void> => {
    setDrillError(null);
    try {
      const res = await invoke('drill:start', { id });
      await refreshDrills();
      navigate(`/practice/${res.sessionId}`);
    } catch (e) {
      setDrillError(`开始专题失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const updateDrillStatus = async (id: string, status: DrillStatus): Promise<void> => {
    setDrillError(null);
    try {
      await invoke('drill:updateStatus', { id, status });
      await refreshDrills();
    } catch (e) {
      setDrillError(`更新专题状态失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const removeDrill = async (drill: SpecialDrill): Promise<void> => {
    const confirmed = await confirmDialog({
      title: '删除专题练习',
      message: `确定删除专题「${drill.title}」吗？只删除这条专题记录，不删除题目和已产生的作答记录。`,
      confirmText: '删除',
      danger: true
    });
    if (!confirmed) return;
    setDrillError(null);
    try {
      await invoke('drill:delete', { id: drill.id });
      if (expandedDrill === drill.id) setExpandedDrill(null);
      await refreshDrills();
    } catch (e) {
      setDrillError(`删除专题失败：${e instanceof Error ? e.message : String(e)}`);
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
              {rows.length === 0
                ? '专题题库暂无题目：历年试卷的题目只在「历年试卷」中按卷练习；手动导入或新建且不挂到历年试卷的题会计入专题题库（入口在题目管理隐藏路由 #/questions）。'
                : '当前筛选没有匹配的知识点，请调整模块或关键词。'}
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

      {/* F-1 / F-6：专题选题（规则 / AI 优化）与专题记录管理 —— 走 drill:* 6 个通道 */}
      <section className="card space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">专题选题（规则 / AI 优化）</h2>
          <span className="text-xs text-slate-400">
            只从专题题库（未挂到历年试卷的题）选题；AI 模式只从候选题里挑选，不凭空生成题目。
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <select
            className="input w-36"
            aria-label="专题模块"
            value={genModule}
            onChange={(e) => setGenModule(e.target.value as ExamModule)}
          >
            {EXAM_MODULES.map((m) => (
              <option key={m} value={m}>
                {EXAM_MODULE_LABELS[m]}
              </option>
            ))}
          </select>
          <label className="flex items-center gap-1 text-xs text-slate-500">
            题量
            <input
              type="number"
              className="input w-16 py-1 text-xs"
              min={DRILL_MIN_QUESTIONS}
              max={DRILL_MAX_QUESTIONS}
              value={genCount}
              onChange={(e) => setGenCount(Number.parseInt(e.target.value, 10) || DRILL_MIN_QUESTIONS)}
            />
          </label>
          <select
            className="input w-28"
            aria-label="专题出题范围"
            value={genScope}
            onChange={(e) => setGenScope(e.target.value as typeof genScope)}
          >
            <option value="all">全部题</option>
            <option value="undone">仅未做</option>
            <option value="wrong">仅错题</option>
          </select>
          <label className="flex items-center gap-1.5 text-xs text-slate-500">
            <input
              type="checkbox"
              className="h-3.5 w-3.5"
              checked={genUseAi}
              onChange={(e) => setGenUseAi(e.target.checked)}
            />
            用 AI 优化选题
          </label>
          <button
            type="button"
            className="btn-primary"
            disabled={drillBusy}
            onClick={() => void generateDrillNow()}
          >
            <Sparkles size={14} /> {drillBusy ? '生成中…' : '生成专题'}
          </button>
        </div>
        {drillNotice !== null && (
          <p role="status" className="break-words text-xs text-slate-600 dark:text-slate-300">
            {drillNotice}
          </p>
        )}
        {drillError !== null && (
          <p role="alert" className="break-words text-xs text-red-600 dark:text-red-400">
            {drillError}
          </p>
        )}
        {drills.length === 0 ? (
          <p className="text-xs text-slate-400">还没有专题记录。</p>
        ) : (
          <ul className="divide-y divide-slate-100 text-sm dark:divide-slate-700/60">
            {drills.map((drill) => {
              const open = expandedDrill === drill.id;
              const questions = drillQuestions[drill.id];
              return (
                <li key={drill.id} className="py-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      className="min-w-0 flex-1 truncate text-left hover:text-[#4775FE]"
                      title="查看专题内题目"
                      onClick={() => void toggleDrillDetail(drill.id)}
                    >
                      {drill.title}
                    </button>
                    <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-500 dark:bg-slate-700 dark:text-slate-300">
                      {DRILL_STATUS_LABELS[drill.status]}
                    </span>
                    <span className="text-xs text-slate-400">
                      {drill.questionIds.length} 题
                      {drill.answeredCount !== undefined ? ` · 已做 ${drill.answeredCount}` : ''}
                      {` · ${drill.generatedBy === 'ai' ? 'AI 选题' : '规则选题'}`}
                    </span>
                    <button
                      type="button"
                      className="btn-outline px-2 py-0.5 text-xs"
                      disabled={drill.questionIds.length === 0}
                      title={drill.questionIds.length === 0 ? '专题没有题目，无法开始' : '开始专题练习'}
                      onClick={() => void startDrill(drill.id)}
                    >
                      <Play size={12} /> 开始
                    </button>
                    {drill.status !== 'completed' && (
                      <button
                        type="button"
                        className="btn-ghost px-2 py-0.5 text-xs"
                        onClick={() => void updateDrillStatus(drill.id, 'completed')}
                      >
                        标记完成
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn-ghost px-2 py-0.5 text-xs text-red-600"
                      onClick={() => void removeDrill(drill)}
                    >
                      删除
                    </button>
                  </div>
                  {open && (
                    <div className="mt-2 rounded-md bg-slate-50 p-2 text-xs dark:bg-slate-900/60">
                      {questions === undefined ? (
                        <span className="text-slate-400">正在读取题目…</span>
                      ) : questions.length === 0 ? (
                        <span className="text-slate-400">该专题没有关联题目。</span>
                      ) : (
                        <ol className="list-decimal space-y-1 pl-5 text-slate-600 dark:text-slate-300">
                          {questions.map((q) => (
                            <li key={q.id} className="break-words">
                              {q.stem.length > 100 ? `${q.stem.slice(0, 100)}…` : q.stem}
                            </li>
                          ))}
                        </ol>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
