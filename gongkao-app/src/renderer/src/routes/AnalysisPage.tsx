/**
 * routes/AnalysisPage.tsx — 学习分析（提示词 6，Recharts）：
 * 模块正确率柱状图 + 趋势折线、薄弱卡片（点击跳组卷）、错因分布、知识点热力矩阵、能力雷达。
 */
import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  Bar,
  CartesianGrid,
  Cell,
  ComposedChart,
  Legend,
  Line,
  Pie,
  PieChart,
  PolarAngleAxis,
  PolarGrid,
  PolarRadiusAxis,
  Radar,
  RadarChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis
} from 'recharts';
import { invoke } from '@renderer/lib/ipc';
import { ScoreGauge } from '@renderer/components/ScoreGauge';
import {
  EXAM_MODULE_LABELS,
  WEAK_PRIORITIES
} from '@shared/constants';
import type {
  ErrorDistScope,
  ErrorDistributionItem,
  ModuleSummary,
  RadarDimension,
  SubModuleHeatRow
} from '@shared/types';
import { ArrowRight, ChevronDown, RefreshCw, Sparkles } from 'lucide-react';

const PRIORITY_STYLES: Record<(typeof WEAK_PRIORITIES)[number], string> = {
  high: 'bg-red-50 border-red-300 text-red-700 dark:bg-red-900/30 dark:border-red-700 dark:text-red-300',
  medium: 'bg-orange-50 border-orange-300 text-orange-700 dark:bg-orange-900/30 dark:border-orange-700 dark:text-orange-300',
  low: 'bg-slate-50 border-slate-200 text-slate-500 dark:bg-slate-700/40 dark:border-slate-600 dark:text-slate-300'
};
const PRIORITY_LABELS: Record<(typeof WEAK_PRIORITIES)[number], string> = {
  high: '高优先级薄弱',
  medium: '需关注',
  low: '正常'
};

const PIE_COLORS = ['#3b82f6', '#f97316', '#22c55e', '#a855f7', '#ef4444', '#14b8a6', '#eab308'];

function accuracyColor(acc: number): string {
  if (acc <= 0) return 'transparent';
  if (acc < 0.4) return '#ef4444';
  if (acc < 0.6) return '#f97316';
  if (acc < 0.8) return '#eab308';
  return '#22c55e';
}

/** 文本用的正确率颜色（0% 时透明色不可见，回退灰色） */
function accuracyText(acc: number): string {
  return acc <= 0 ? '#94a3b8' : accuracyColor(acc);
}

export function AnalysisPage(): JSX.Element {
  const navigate = useNavigate();
  const [days, setDays] = useState<number | undefined>(undefined);
  const [summaries, setSummaries] = useState<ModuleSummary[]>([]);
  const [errors, setErrors] = useState<ErrorDistributionItem[]>([]);
  const [heat, setHeat] = useState<SubModuleHeatRow[]>([]);
  const [radar, setRadar] = useState<RadarDimension[]>([]);
  const [scope, setScope] = useState<ErrorDistScope>('all');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // 知识点掌握树：展开的模块集合
  const [openModules, setOpenModules] = useState<ReadonlySet<string>>(new Set());
  const toggleModule = useCallback((m: string): void => {
    setOpenModules((prev) => {
      const next = new Set(prev);
      if (next.has(m)) next.delete(m);
      else next.add(m);
      return next;
    });
  }, []);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const [s, e, h, r] = await Promise.all([
        invoke('analytics:moduleSummary', { days }),
        invoke('analytics:errorDistribution', { days, scope }),
        invoke('analytics:subModuleHeatmap', { days }),
        invoke('analytics:radar', { days })
      ]);
      setSummaries(s.summaries);
      setErrors(e.items);
      setHeat(h.rows);
      setRadar(r.dimensions);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [days, scope]);

  useEffect(() => {
    void load();
  }, [load]);

  const chartData = summaries.map((s) => ({
    name: EXAM_MODULE_LABELS[s.module],
    accuracy: Math.round(s.accuracy * 100),
    answered: s.answered,
    avgTime: Math.round(s.avgTime)
  }));

  const trendTarget = summaries.find((s) => s.priority === 'high') ?? summaries.find((s) => s.answered > 0);
  const trendData = trendTarget?.trend.map((t) => ({
    date: t.date.slice(5),
    accuracy: Math.round(t.accuracy * 100)
  })) ?? [];

  const maxSubModules = Math.max(1, ...heat.map((row) => row.cells.length));

  return (
    <div className="mx-auto max-w-6xl space-y-6 p-6">
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-bold">学习分析</h1>
        <div className="flex items-center gap-2 text-sm">
          {(
            [
              [undefined, '全部'],
              [7, '近 7 天'],
              [30, '近 30 天']
            ] as Array<[number | undefined, string]>
          ).map(([d, label]) => (
            <button
              key={label}
              type="button"
              className={`chip ${days === d ? 'border-blue-500 text-blue-600' : 'border-slate-300'}`}
              onClick={() => setDays(d)}
            >
              {label}
            </button>
          ))}
          <button type="button" className="btn-ghost" onClick={() => void load()}>
            <RefreshCw size={14} />
          </button>
        </div>
      </div>

      {error !== null && <div className="text-sm text-red-600">{error}</div>}
      {loading && <div className="text-sm text-slate-400">加载中…</div>}

      {/* 综合得分仪表盘（对标粉笔模考报告：半圆弧 + 85+ 封顶） */}
      <ScoreGauge
        correct={summaries.reduce((a, s) => a + s.correct, 0)}
        answered={summaries.reduce((a, s) => a + s.answered, 0)}
      />

      {/* 模块与知识点掌握树（对标粉笔报告页：模块行可展开到二级考点，列：已答/答对/正确率/平均用时） */}
      <section className="card p-4">
        <div className="mb-2 flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">模块与知识点掌握</h2>
          <Link to="/catalog" className="text-xs text-blue-600 hover:underline dark:text-blue-400">
            去考点目录逐个攻克 →
          </Link>
        </div>
        {summaries.every((s) => s.answered === 0) ? (
          <p className="py-6 text-center text-sm text-slate-400">还没有作答数据，先去练习几组题。</p>
        ) : (
          <div className="space-y-1.5">
            {summaries
              .filter((s) => s.answered > 0)
              .map((s) => {
                const open = openModules.has(s.module);
                const cells = (heat.find((h) => h.module === s.module)?.cells ?? []).filter((c) => c.answered > 0);
                return (
                  <div
                    key={s.module}
                    className="rounded-lg border border-slate-100 dark:border-slate-700"
                  >
                    <button
                      type="button"
                      className="flex w-full items-center gap-3 px-3 py-2.5 text-sm"
                      onClick={() => toggleModule(s.module)}
                    >
                      <ChevronDown
                        size={16}
                        className={`shrink-0 text-blue-500 transition-transform ${open ? '' : '-rotate-90'}`}
                      />
                      <span className="w-28 shrink-0 truncate text-left font-semibold">
                        {EXAM_MODULE_LABELS[s.module]}
                      </span>
                      <span className="ml-auto flex flex-wrap items-center justify-end gap-x-3 gap-y-0.5 text-xs text-slate-500">
                        <span>
                          已答 <b className="font-semibold text-slate-700 dark:text-slate-200">{s.answered}</b>
                        </span>
                        <span className="text-slate-300 dark:text-slate-600">|</span>
                        <span>
                          答对 <b className="font-semibold text-emerald-600 dark:text-emerald-400">{s.correct}</b>
                        </span>
                        <span className="text-slate-300 dark:text-slate-600">|</span>
                        <span>
                          正确率{' '}
                          <b className="font-semibold" style={{ color: accuracyText(s.accuracy) }}>
                            {Math.round(s.accuracy * 100)}%
                          </b>
                        </span>
                        <span className="text-slate-300 dark:text-slate-600">|</span>
                        <span>
                          平均 <b className="font-semibold text-slate-700 dark:text-slate-200">{Math.round(s.avgTime)}秒</b>
                        </span>
                      </span>
                    </button>
                    {open && (
                      <div className="border-t border-slate-100 px-10 py-2.5 dark:border-slate-700">
                        {cells.length === 0 ? (
                          <p className="py-1.5 text-xs text-slate-400">该模块还没有按知识点的细分数据。</p>
                        ) : (
                          <ul className="space-y-1.5">
                            {cells.map((c) => (
                              <li key={c.subModule} className="flex items-center gap-3 text-xs">
                                <span
                                  className="w-36 shrink-0 truncate text-slate-600 dark:text-slate-300"
                                  title={c.subModule}
                                >
                                  {c.subModule}
                                </span>
                                <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-700">
                                  <div
                                    className="h-full rounded-full"
                                    style={{
                                      width: `${Math.max(2, Math.round(c.accuracy * 100))}%`,
                                      backgroundColor: accuracyText(c.accuracy)
                                    }}
                                  />
                                </div>
                                <span className="w-24 shrink-0 text-right text-slate-500">
                                  {Math.round(c.accuracy * 100)}% · {c.answered} 题
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
          </div>
        )}
      </section>

      {/* 薄弱模块卡片 */}
      <section>
        <h2 className="mb-2 text-sm font-semibold">薄弱诊断</h2>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          {summaries
            .filter((s) => s.answered > 0)
            .sort((a, b) => {
              const order: Record<string, number> = { high: 0, medium: 1, low: 2 };
              return (order[a.priority] ?? 3) - (order[b.priority] ?? 3);
            })
            .slice(0, 6)
            .map((s) => (
              <button
                key={s.module}
                type="button"
                onClick={() => navigate(`/compose?module=${s.module}`)}
                className={`rounded-lg border p-3 text-left transition-transform hover:scale-[1.02] ${PRIORITY_STYLES[s.priority]}`}
              >
                <div className="flex items-center justify-between">
                  <span className="font-semibold">{EXAM_MODULE_LABELS[s.module]}</span>
                  <span className="text-xs">{PRIORITY_LABELS[s.priority]}</span>
                </div>
                <div className="mt-1 text-sm">
                  正确率 {(s.accuracy * 100).toFixed(0)}% · 答题 {s.answered} · 平均{' '}
                  {Math.round(s.avgTime)}s
                </div>
                <div className="mt-1 flex items-center gap-1 text-xs opacity-70">
                  针对该模块组卷 <ArrowRight size={12} />
                </div>
              </button>
            ))}
          {summaries.every((s) => s.answered === 0) && (
            <p className="text-sm text-slate-500">还没有作答数据。先去「组卷练习」刷几组题，这里会出现模块画像。</p>
          )}
        </div>
      </section>

      {/* 模块正确率 + 趋势 */}
      <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="card p-4">
          <h2 className="mb-2 text-sm font-semibold">模块正确率（%）与平均用时</h2>
          <div className="h-72">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={chartData} margin={{ top: 8, right: 8, bottom: 24, left: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#94a3b855" />
                <XAxis dataKey="name" angle={-24} textAnchor="end" height={54} fontSize={11} />
                <YAxis yAxisId="left" domain={[0, 100]} fontSize={11} />
                <YAxis yAxisId="right" orientation="right" fontSize={11} />
                <Tooltip />
                <Legend wrapperStyle={{ fontSize: 11 }} />
                <Bar yAxisId="left" dataKey="accuracy" name="正确率 %" fill="#3b82f6" radius={[3, 3, 0, 0]} />
                <Line yAxisId="right" dataKey="avgTime" name="平均用时 s" stroke="#f97316" />
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div className="card p-4">
          <h2 className="mb-2 text-sm font-semibold">
            {trendTarget !== undefined ? `${EXAM_MODULE_LABELS[trendTarget.module]} 正确率趋势` : '正确率趋势'}
          </h2>
          {trendData.length === 0 ? (
            <p className="py-16 text-center text-sm text-slate-400">暂无趋势数据</p>
          ) : (
            <div className="h-72">
              <ResponsiveContainer width="100%" height="100%">
                <ComposedChart data={trendData} margin={{ top: 8, right: 8, bottom: 24, left: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#94a3b855" />
                  <XAxis dataKey="date" fontSize={11} />
                  <YAxis domain={[0, 100]} fontSize={11} />
                  <Tooltip />
                  <Line type="monotone" dataKey="accuracy" name="正确率 %" stroke="#22c55e" dot />
                </ComposedChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>
      </section>

      {/* 错因 + 雷达 */}
      <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="card p-4">
          <div className="mb-2 flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">错因分布</h2>
            <div className="flex items-center gap-1 text-xs">
              {(
                [
                  ['all', '全部'],
                  ['wrong', '真实错题'],
                  ['lucky', '蒙对']
                ] as Array<[ErrorDistScope, string]>
              ).map(([sc, label]) => (
                <button
                  key={sc}
                  type="button"
                  className={`chip ${scope === sc ? 'border-blue-500 text-blue-600' : 'border-slate-300'}`}
                  onClick={() => setScope(sc)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          {errors.length === 0 ? (
            <p className="py-16 text-center text-sm text-slate-400">
              {scope === 'lucky'
                ? '做题时在解析面板把错因标为「蒙对」，蒙对但没把握的题会在这里统计。'
                : '做题后在解析面板标记错因，这里会统计。'}
            </p>
          ) : (
            <div className="h-72">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie
                    data={errors}
                    dataKey="count"
                    nameKey="tag"
                    innerRadius={50}
                    outerRadius={100}
                    label={(entry) => String((entry as { tag?: string }).tag ?? '')}
                  >
                    {errors.map((entry, i) => (
                      <Cell key={entry.tag} fill={PIE_COLORS[i % PIE_COLORS.length]} />
                    ))}
                  </Pie>
                  <Tooltip />
                  <Legend wrapperStyle={{ fontSize: 11 }} />
                </PieChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>

        <div className="card p-4">
          <h2 className="mb-2 text-sm font-semibold">能力雷达</h2>
          <div className="h-72">
            <ResponsiveContainer width="100%" height="100%">
              <RadarChart data={radar} outerRadius="72%">
                <PolarGrid stroke="#94a3b855" />
                <PolarAngleAxis dataKey="label" fontSize={10} />
                <PolarRadiusAxis domain={[0, 100]} fontSize={10} />
                <Radar dataKey="value" stroke="#3b82f6" fill="#3b82f6" fillOpacity={0.4} />
                <Tooltip />
              </RadarChart>
            </ResponsiveContainer>
          </div>
        </div>
      </section>

      {/* 知识点热力 */}
      <section className="card p-4">
        <h2 className="mb-2 text-sm font-semibold">知识点热力（色越红正确率越低）</h2>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[600px] border-collapse text-xs">
            <tbody>
              {heat.map((row) => (
                <tr key={row.module}>
                  <td className="w-24 border border-slate-200 px-2 py-1.5 font-medium dark:border-slate-600">
                    {EXAM_MODULE_LABELS[row.module]}
                  </td>
                  {Array.from({ length: maxSubModules }).map((_, i) => {
                    const cell = row.cells[i];
                    if (cell === undefined || cell.answered === 0) {
                      return (
                        <td key={i} className="border border-slate-200 px-2 py-1.5 text-slate-300 dark:border-slate-600">
                          —
                        </td>
                      );
                    }
                    return (
                      <td
                        key={i}
                        className="border border-slate-200 px-2 py-1.5 text-center dark:border-slate-600"
                        style={{ backgroundColor: `${accuracyColor(cell.accuracy)}33` }}
                        title={`${cell.subModule}：${Math.round(cell.accuracy * 100)}%（${cell.answered} 题）`}
                      >
                        <span className="font-medium" style={{ color: accuracyColor(cell.accuracy) }}>
                          {Math.round(cell.accuracy * 100)}%
                        </span>
                        <span className="ml-1 text-slate-400">{cell.subModule.slice(0, 6)}</span>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* AI 诊断入口 */}
      <section className="card flex items-center justify-between p-4">
        <div className="flex items-center gap-2 text-sm text-slate-600 dark:text-slate-300">
          <Sparkles size={16} className="text-blue-500" />
          需要更深入的解读？在「设置 → AI 配置」配置模型后生成 AI 薄弱诊断报告。
        </div>
        <button type="button" className="btn-outline" onClick={() => navigate('/settings')}>
          前往配置
        </button>
      </section>
    </div>
  );
}
