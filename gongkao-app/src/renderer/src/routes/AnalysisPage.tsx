/**
 * routes/AnalysisPage.tsx — 学习分析（对标粉笔网页版「用户报告」的三栏报告布局）：
 * 顶部三卡：预测分圆环 / 能力分析雷达 / 正确率「我的 vs 目标」紧凑行；
 * 下方保留：预测分趋势、模块与知识点掌握、薄弱诊断、模块正确率与趋势、错因分布、知识点热力、AI 诊断。
 * 全部数据来自本地 IPC，无排名 / 击败考生等全站指标。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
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
import { MarkdownView } from '@renderer/components/common/MarkdownView';
import { ReportTabs } from '@renderer/components/report/ReportTabs';
import { describeGoalProgress } from '@renderer/lib/goalProgress';
import { EXAM_MODULE_LABELS, WEAK_PRIORITIES } from '@shared/constants';
import { useReloadOnContentChange } from '@renderer/lib/contentRefresh';
import { composePathForModule } from '@renderer/lib/composeTargets';
import type {
  AiAnalysisRecordView,
  ErrorDistScope,
  ErrorDistributionItem,
  ModuleGoalGap,
  ModuleSummary,
  OverviewStats,
  RadarDimension,
  ScoreTrendPoint,
  SubModuleHeatRow,
  TagHeatRow
} from '@shared/types';
import {
  ArrowRight,
  Check,
  ChevronDown,
  ClipboardCheck,
  RefreshCw,
  Sparkles,
  Star,
  Target,
  Trophy
} from 'lucide-react';

const CARD_CLASS = 'card rounded-xl border-slate-100 p-4 dark:border-slate-700/80';

const PRIORITY_STYLES: Record<(typeof WEAK_PRIORITIES)[number], string> = {
  high: 'bg-red-50 border-red-300 text-red-700 dark:bg-red-900/30 dark:border-red-700 dark:text-red-300',
  medium:
    'bg-orange-50 border-orange-300 text-orange-700 dark:bg-orange-900/30 dark:border-orange-700 dark:text-orange-300',
  low: 'bg-slate-50 border-slate-200 text-slate-500 dark:bg-slate-700/40 dark:border-slate-600 dark:text-slate-300'
};
const PRIORITY_LABELS: Record<(typeof WEAK_PRIORITIES)[number], string> = {
  high: '高优先级薄弱',
  medium: '需关注',
  low: '低优先级'
};
const PRIORITY_HINTS: Record<(typeof WEAK_PRIORITIES)[number], string> = {
  high: '正确率低于 60% 且平均用时高于整体平均',
  medium: '正确率 60%–80%，或平均用时明显偏慢',
  low: '未触发薄弱条件；若正确率很低但用时很短也会落在这一档，请结合正确率判断'
};

const PIE_COLORS = ['#3b82f6', '#f97316', '#22c55e', '#a855f7', '#ef4444', '#14b8a6', '#eab308'];

const MY_BLUE = '#4775FE';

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

/** 百分比展示：整数不带小数，其余保留 1 位（0.623 → 62.3%） */
function formatPercent(value: number): string {
  const pct = Math.round(value * 1000) / 10;
  return `${pct % 1 === 0 ? pct.toFixed(0) : pct.toFixed(1)}%`;
}

export function AnalysisPage(): JSX.Element {
  const navigate = useNavigate();
  const [days, setDays] = useState<number | undefined>(undefined);
  const [summaries, setSummaries] = useState<ModuleSummary[]>([]);
  const [errors, setErrors] = useState<ErrorDistributionItem[]>([]);
  const [heat, setHeat] = useState<SubModuleHeatRow[]>([]);
  /** F19-9：标签维度热力（与 sub_module 热力同一协议返回） */
  const [tagHeat, setTagHeat] = useState<TagHeatRow[]>([]);
  const [radar, setRadar] = useState<RadarDimension[]>([]);
  const [gaps, setGaps] = useState<ModuleGoalGap[]>([]);
  const [scoreTrend, setScoreTrend] = useState<ScoreTrendPoint[]>([]);
  const [overview, setOverview] = useState<OverviewStats | null>(null);
  const [goalScore, setGoalScore] = useState<number | null>(null);
  const [scope, setScope] = useState<ErrorDistScope>('all');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // AI 薄弱诊断（此前 ai:diagnose / ai:analysisHistory 通道完全没被界面调用，功能空转）
  const [aiReport, setAiReport] = useState<string | null>(null);
  const [aiModel, setAiModel] = useState('');
  const [aiBusy, setAiBusy] = useState(false);
  const [aiMessage, setAiMessage] = useState<string | null>(null);
  const [aiHistory, setAiHistory] = useState<AiAnalysisRecordView[]>([]);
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

  const loadSeqRef = useRef(0);
  // AI 报告请求绑定时间范围：切换天数后旧报告不能继续显示为新范围的结论
  const daysRef = useRef(days);
  daysRef.current = days;
  const aiSeqRef = useRef(0);
  const load = useCallback(async (): Promise<void> => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const [s, e, h, r, g, trend, ov, goal] = await Promise.all([
        invoke('analytics:moduleSummary', { days }),
        invoke('analytics:errorDistribution', { days, scope }),
        invoke('analytics:subModuleHeatmap', { days }),
        invoke('analytics:radar', { days }),
        invoke('analytics:moduleGaps', { days }),
        invoke('analytics:scoreTrend', { limit: 100, days }),
        invoke('analytics:overview', {}),
        // 目标分只是展示增强项：读取失败不应让整页分析数据一起失败
        invoke('goals:get', {}).catch(() => null)
      ]);
      if (seq !== loadSeqRef.current) return;
      setSummaries(s.summaries);
      setErrors(e.items);
      setHeat(h.rows);
      setTagHeat(h.tagRows ?? []);
      setRadar(r.dimensions);
      setGaps(g.rows);
      setScoreTrend(trend.points);
      setOverview(ov.stats);
      setGoalScore(goal?.goal.targetScore ?? null);
    } catch (err) {
      if (seq === loadSeqRef.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [days, scope]);

  useEffect(() => {
    void load();
  }, [load]);

  // 时间范围变化：上一范围的 AI 报告不能继续展示（否则会被当成新范围结论）
  useEffect(() => {
    setAiReport(null);
    setAiModel('');
    setAiMessage(null);
    setAiBusy(false);
    aiSeqRef.current += 1;
  }, [days]);

  useReloadOnContentChange(load);

  /** 生成 AI 薄弱诊断报告（调用 ai:diagnose；失败时展示可读原因，不静默） */
  const generateAiReport = useCallback(async (): Promise<void> => {
    const seq = ++aiSeqRef.current;
    const requestedDays = days;
    setAiBusy(true);
    setAiMessage(null);
    try {
      const res = await invoke('ai:diagnose', { days: requestedDays });
      // 切换时间范围后旧报告直接丢弃（否则会把 7 天结论显示在 30 天筛选下）
      if (seq !== aiSeqRef.current || daysRef.current !== requestedDays) return;
      if (res.ok) {
        setAiReport(res.reportMarkdown);
        setAiModel(res.modelUsed);
        setAiMessage('诊断报告已生成。');
        // 历史刷新失败不能把已经生成的报告标成「诊断失败」。
        try {
          const hist = await invoke('ai:analysisHistory', { page: 1, pageSize: 10 });
          if (seq === aiSeqRef.current && daysRef.current === requestedDays) {
            setAiHistory(hist.items);
          }
        } catch {
          // 历史列表是增强数据，保留成功报告与成功提示。
        }
      } else {
        setAiMessage(res.error ?? 'AI 诊断失败（未配置模型或服务不可用）');
      }
    } catch (e) {
      if (seq === aiSeqRef.current && daysRef.current === requestedDays) {
        setAiMessage(`AI 诊断失败：${e instanceof Error ? e.message : String(e)}`);
      }
    } finally {
      if (seq === aiSeqRef.current) setAiBusy(false);
    }
  }, [days]);

  // 载入 AI 分析历史（进页面即加载，无需先生成）
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const hist = await invoke('ai:analysisHistory', { page: 1, pageSize: 10 });
        if (!cancelled) setAiHistory(hist.items);
      } catch {
        // AI 历史加载失败不影响分析页其他功能
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const chartData = summaries.map((s) => ({
    name: EXAM_MODULE_LABELS[s.module],
    accuracy: Math.round(s.accuracy * 100),
    answered: s.answered,
    avgTime: Math.round(s.avgTime)
  }));

  const trendTarget =
    summaries.find((s) => s.priority === 'high') ?? summaries.find((s) => s.answered > 0);
  const trendData =
    trendTarget?.trend.map((t) => ({
      date: t.date.slice(5),
      accuracy: Math.round(t.accuracy * 100)
    })) ?? [];

  const maxSubModules = Math.max(1, ...heat.map((row) => row.cells.length));

  // 顶部报告卡口径（答题数 / 正确率跟随时间筛选；场次用本机累计值）
  const totalAnswered = summaries.reduce((a, s) => a + s.answered, 0);
  const totalCorrect = summaries.reduce((a, s) => a + s.correct, 0);
  const overallAccuracy = totalAnswered > 0 ? totalCorrect / totalAnswered : 0;
  const sessionCount = overview?.totalSessions ?? 0;
  // F-7：目标总分 vs 累计预测分（overview.scoreEstimate，不受时间筛选影响）；无作答不计算达成。
  const goalProgress =
    overview !== null && goalScore !== null
      ? describeGoalProgress(overview.scoreEstimate, goalScore, overview.totalAnswers > 0)
      : null;
  // 顶部「正确率」卡只展示行测六模块（与粉笔用户报告的 行测 口径一致）；
  // 申论模块仍保留在下方「模块与知识点掌握」中，不丢数据。
  const GAP_MODULE_ORDER = [
    'political_theory',
    'common_knowledge',
    'verbal',
    'quantitative',
    'judgment',
    'data_analysis'
  ] as const;
  const gapRows = gaps
    .filter(
      (g) =>
        (g.totalInBank > 0 || g.answered > 0) &&
        (GAP_MODULE_ORDER as readonly string[]).includes(g.module)
    )
    .sort(
      (a, b) =>
        GAP_MODULE_ORDER.indexOf(a.module as (typeof GAP_MODULE_ORDER)[number]) -
        GAP_MODULE_ORDER.indexOf(b.module as (typeof GAP_MODULE_ORDER)[number])
    );
  // 雷达原始数据含「模块正确率 + 各模块用时效率 + 整体稳定度」十余维，小卡内会标签重叠；
  // 顶卡只画模块正确率 6 轴（贴合粉笔报告），并叠加 goals 目标层；稳定度另用小字展示。
  const targetByLabel = new Map(
    gaps.map((g) => [EXAM_MODULE_LABELS[g.module], Math.round(g.targetAccuracy * 100)] as const)
  );
  // 雷达图也按粉笔顺序排轴：政治理论 → 常识 → 言语 → 数量 → 判断 → 资料
  const RADAR_LABEL_ORDER = GAP_MODULE_ORDER.map((m) => EXAM_MODULE_LABELS[m]);
  const moduleRadar = radar
    .filter((d) => d.label !== '整体稳定度' && !d.label.includes('·'))
    .map((d) => ({ ...d, target: targetByLabel.get(d.label) ?? 0 }))
    .sort((a, b) => RADAR_LABEL_ORDER.indexOf(a.label) - RADAR_LABEL_ORDER.indexOf(b.label));
  const stabilityValue = radar.find((d) => d.label === '整体稳定度')?.value;
  const hasRadarData = moduleRadar.length > 0;

  return (
    <div className="mx-auto max-w-6xl space-y-5 p-4 sm:p-6">
      {/* 学习报告一级页签：练习历史 / 用户报告 / 我的错题 / 我的笔记 / 我的收藏 */}
      <ReportTabs active="report" />

      <header className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-slate-400">基于本机作答记录的离线学习报告</p>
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
              aria-pressed={days === d}
              className={`chip px-3 py-1 ${
                days === d
                  ? 'border-[#4775FE] bg-blue-50 text-[#4775FE] dark:bg-blue-900/30 dark:text-blue-300'
                  : 'border-slate-200 bg-white text-slate-500 hover:border-blue-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-400'
              }`}
              onClick={() => setDays(d)}
            >
              {label}
            </button>
          ))}
          <button
            type="button"
            className="btn-ghost p-1.5"
            onClick={() => void load()}
            title="刷新分析数据"
            aria-label="刷新分析数据"
          >
            <RefreshCw size={15} className={loading ? 'animate-spin' : undefined} />
          </button>
        </div>
      </header>

      {error !== null && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-600 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300">
          {error}
        </div>
      )}
      {loading && <div className="text-xs text-slate-400">加载中…</div>}

      {/* 顶部三栏报告卡（粉笔布局：左列预测分 + 趋势，中列能力雷达，右列正确率） */}
      <section className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <div className="min-w-0 space-y-4">
        {/* 1. 预测分：270° 圆环 + 本地统计 */}
        <div className={`${CARD_CLASS} flex min-w-0 flex-col`}>
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-800 dark:text-slate-100">预测分</h2>
            <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-medium text-[#4775FE] dark:bg-blue-900/30 dark:text-blue-300">
              本地统计
            </span>
          </div>
          <div className="flex flex-1 items-center justify-center py-3">
            <ScoreGauge correct={totalCorrect} answered={totalAnswered} />
          </div>
          <ul className="mt-1 divide-y divide-slate-100 border-t border-slate-100 dark:divide-slate-700/60 dark:border-slate-700/60">
            <li className="flex items-center justify-between gap-2 py-2.5">
              <span className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                <span className="flex h-6 w-6 items-center justify-center rounded-full bg-rose-50 text-rose-500 dark:bg-rose-500/15 dark:text-rose-300">
                  <ClipboardCheck size={13} />
                </span>
                答题数量
              </span>
              <span className="text-sm font-semibold tabular-nums text-slate-800 dark:text-slate-100">
                {totalAnswered}
                <span className="ml-1 text-[11px] font-normal text-slate-400">道</span>
              </span>
            </li>
            <li className="flex items-center justify-between gap-2 py-2.5">
              <span className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                <span className="flex h-6 w-6 items-center justify-center rounded-full bg-violet-50 text-violet-500 dark:bg-violet-500/15 dark:text-violet-300">
                  <Star size={13} />
                </span>
                正确率
              </span>
              <span className="text-sm font-semibold tabular-nums text-slate-800 dark:text-slate-100">
                {totalAnswered > 0 ? formatPercent(overallAccuracy) : '—'}
              </span>
            </li>
            <li
              className="flex items-center justify-between gap-2 py-2.5"
              title="本机累计练习场次（不受时间筛选影响）"
            >
              <span className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                <span className="flex h-6 w-6 items-center justify-center rounded-full bg-amber-50 text-amber-500 dark:bg-amber-500/15 dark:text-amber-300">
                  <Trophy size={13} />
                </span>
                练习场次
              </span>
              <span className="text-sm font-semibold tabular-nums text-slate-800 dark:text-slate-100">
                {sessionCount}
                <span className="ml-1 text-[11px] font-normal text-slate-400">场</span>
              </span>
            </li>
          </ul>
          {goalScore !== null && (
            <div className="mt-auto border-t border-slate-100 pt-2 text-xs text-slate-500 dark:border-slate-700/60 dark:text-slate-400">
              {goalProgress === null
                ? `目标总分 ${goalScore} 分（暂无累计作答，暂不计算达成情况）`
                : `目标总分 ${goalScore} 分 · 累计预测分 ${overview?.scoreEstimate ?? 0} 分 · ${goalProgress.label}`}
            </div>
          )}
        </div>

        {/* 预测分趋势（每次交卷一个点；与粉笔一致放在预测分卡下方同一列） */}
        <section className={CARD_CLASS}>
          <h2 className="mb-2 text-sm font-semibold">预测分趋势</h2>
          {scoreTrend.length > 1 ? (
            <div className="h-44">
              <ResponsiveContainer width="100%" height="100%">
                <ComposedChart
                  data={scoreTrend.map((p) => ({
                    date: new Date(p.capturedAt).toLocaleDateString('zh-CN', {
                      month: 'numeric',
                      day: 'numeric'
                    }),
                    score: p.scoreEstimate,
                    sessionScore: p.sessionScore
                  }))}
                  margin={{ top: 8, right: 8, bottom: 0, left: -18 }}
                >
                  <CartesianGrid strokeDasharray="3 3" stroke="#94a3b855" />
                  <XAxis dataKey="date" fontSize={10} />
                  <YAxis domain={[0, 100]} fontSize={10} />
                  <Tooltip />
                  <Legend wrapperStyle={{ fontSize: 10 }} />
                  <Line
                    type="monotone"
                    dataKey="score"
                    name="预测分"
                    stroke="#4775FE"
                    strokeWidth={2}
                    dot
                  />
                  <Line
                    type="monotone"
                    dataKey="sessionScore"
                    name="单场得分"
                    stroke="#f97316"
                    strokeDasharray="4 4"
                    dot={false}
                  />
                </ComposedChart>
              </ResponsiveContainer>
            </div>
          ) : (
            <p className="flex h-44 items-center justify-center px-4 text-center text-xs leading-relaxed text-slate-400">
              交卷 2 次以上后，这里会按每次交卷生成预测分折线。
            </p>
          )}
        </section>
        </div>

        {/* 2. 能力分析：雷达图居中，维度标签在外侧 */}
        <div className={`${CARD_CLASS} flex min-w-0 flex-col`}>
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-800 dark:text-slate-100">能力分析</h2>
            <span className="text-[10px] text-slate-400">模块正确率 · 本地</span>
          </div>
          {!hasRadarData ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 py-10 text-center">
              <Target size={26} className="text-slate-300 dark:text-slate-600" />
              <p className="max-w-[220px] text-xs leading-relaxed text-slate-400">
                {loading ? '加载中…' : '还没有作答数据，完成一组练习后这里会生成能力画像。'}
              </p>
            </div>
          ) : (
            <>
              <div className="mt-1 min-h-[250px] flex-1">
                <ResponsiveContainer width="100%" height="100%">
                  <RadarChart
                    data={moduleRadar}
                    outerRadius="62%"
                    margin={{ top: 10, right: 22, bottom: 6, left: 22 }}
                  >
                    <PolarGrid stroke="#94a3b8" strokeOpacity={0.45} />
                    <PolarAngleAxis dataKey="label" tick={{ fontSize: 10, fill: '#94a3b8' }} />
                    <PolarRadiusAxis domain={[0, 100]} tick={false} axisLine={false} />
                    <Radar
                      name="目标"
                      dataKey="target"
                      stroke="#FF6B6B"
                      fill="#FF6B6B"
                      fillOpacity={0.12}
                      strokeWidth={1.5}
                      strokeDasharray="4 3"
                    />
                    <Radar
                      name="我的"
                      dataKey="value"
                      stroke={MY_BLUE}
                      fill={MY_BLUE}
                      fillOpacity={0.35}
                      strokeWidth={2}
                    />
                    <Tooltip />
                  </RadarChart>
                </ResponsiveContainer>
              </div>
              <div className="mt-1 flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-[11px] text-slate-500 dark:text-slate-400">
                <span className="flex items-center gap-1">
                  <span className="h-2 w-2 rounded-sm bg-[#4775FE]" />
                  我的
                </span>
                <span className="flex items-center gap-1">
                  <span className="h-2 w-2 rounded-sm bg-[#FF6B6B]" />
                  目标
                </span>
                {stabilityValue !== undefined && (
                  <>
                    <span className="text-slate-300 dark:text-slate-600">|</span>
                    <span>整体稳定度 {stabilityValue}</span>
                  </>
                )}
              </div>
            </>
          )}
        </div>

        {/* 3. 正确率：我的 vs 目标（紧凑行版，subModule 详情仍在下方掌握树） */}
        <div className={`${CARD_CLASS} flex min-w-0 flex-col`}>
          <div className="mb-2 flex items-start justify-between gap-2">
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-slate-800 dark:text-slate-100">正确率</h2>
              <p className="mt-0.5 text-[11px] text-slate-400">
                我的 vs 目标{goalScore !== null ? ` · 目标总分 ${goalScore}` : ''}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-3 pt-1 text-[11px] text-slate-500 dark:text-slate-400">
              <span className="flex items-center gap-1">
                <span className="h-2 w-2 rounded-sm bg-[#4775FE]" />
                我的
              </span>
              <span className="flex items-center gap-1">
                <span className="h-2 w-2 rounded-sm bg-[#FF6B6B]" />
                目标
              </span>
            </div>
          </div>
          {gapRows.length === 0 ? (
            <p className="flex flex-1 items-center justify-center py-8 text-center text-xs text-slate-400">
              {loading ? '加载中…' : '暂无题目数据；题库会从本地文件夹自动加载，加载后这里显示各模块进度。'}
            </p>
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-slate-700/60">
              {gapRows.map((g) => {
                const myPct = Math.round(g.myAccuracy * 1000) / 10;
                const targetPct = Math.round(g.targetAccuracy * 100);
                const onTarget = g.answered > 0 && g.myAccuracy >= g.targetAccuracy;
                const label = EXAM_MODULE_LABELS[g.module];
                return (
                  <div
                    key={g.module}
                    className="flex items-center gap-1.5 py-1.5"
                    title={`${label}：我的 ${formatPercent(g.myAccuracy)}，目标 ${targetPct}%`}
                  >
                    <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[#4775FE] text-white">
                      <Check size={9} strokeWidth={3.5} />
                    </span>
                    <span
                      className="w-14 shrink-0 truncate text-[11px] font-medium text-slate-700 dark:text-slate-200"
                      title={label}
                    >
                      {label}
                    </span>
                    <span
                      className="w-14 shrink-0 truncate text-[10px] tabular-nums text-slate-400"
                      title={`已做 ${g.answered} 题 / 题库 ${g.totalInBank} 题`}
                    >
                      {g.answered}/{g.totalInBank}
                    </span>
                    <div className="relative h-2 min-w-0 flex-1 rounded-full bg-slate-100 dark:bg-slate-700">
                      <div
                        className="h-full rounded-full bg-[#4775FE]"
                        style={{ width: `${Math.min(100, Math.max(0, myPct))}%` }}
                      />
                      <div
                        className="absolute top-1/2 h-3.5 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#FF6B6B]"
                        style={{ left: `${targetPct}%` }}
                        title={`目标正确率 ${targetPct}%`}
                      />
                    </div>
                    <span className="flex w-11 shrink-0 flex-col items-end leading-none">
                      <span
                        className={`text-xs font-semibold tabular-nums ${
                          onTarget
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-[#4775FE] dark:text-blue-300'
                        }`}
                      >
                        {formatPercent(g.myAccuracy)}
                      </span>
                      <span className="mt-0.5 text-[9px] tabular-nums text-[#FF6B6B]">
                        目标{targetPct}%
                      </span>
                    </span>
                  </div>
                );
              })}
            </div>
          )}
          <div className="mt-auto pt-2">
            <p className="text-[11px] leading-relaxed text-slate-400">
              红色竖线是各模块目标正确率；蓝条是你的当前正确率，超过目标的模块百分比显示为绿色。
              差距大的模块建议优先组卷强化。
            </p>
            <div className="mt-1 flex items-center justify-end">
              <Link
                to="/settings"
                className="text-[11px] font-medium text-[#4775FE] hover:underline dark:text-blue-400"
              >
                调整目标 →
              </Link>
            </div>
          </div>
        </div>
      </section>

      {/* 模块与知识点掌握树（对标粉笔报告页：模块行可展开到二级考点，列：已答/答对/正确率/平均用时） */}
      <section className={CARD_CLASS}>
        <div className="mb-2 flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">模块与知识点掌握</h2>
          <Link to="/catalog" className="text-xs text-blue-600 hover:underline dark:text-blue-400">
            去考点目录逐个攻克 →
          </Link>
        </div>
        {summaries.every((s) => s.answered === 0) ? (
          <p className="py-6 text-center text-sm text-slate-400">
            还没有作答数据，先去练习几组题。
          </p>
        ) : (
          <div className="space-y-1.5">
            {summaries
              .filter((s) => s.answered > 0)
              .map((s) => {
                const open = openModules.has(s.module);
                const cells = (heat.find((h) => h.module === s.module)?.cells ?? []).filter(
                  (c) => c.answered > 0
                );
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
                          已答{' '}
                          <b className="font-semibold text-slate-700 dark:text-slate-200">
                            {s.answered}
                          </b>
                        </span>
                        <span className="text-slate-300 dark:text-slate-600">|</span>
                        <span>
                          答对{' '}
                          <b className="font-semibold text-emerald-600 dark:text-emerald-400">
                            {s.correct}
                          </b>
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
                          平均{' '}
                          <b className="font-semibold text-slate-700 dark:text-slate-200">
                            {Math.round(s.avgTime)}秒
                          </b>
                        </span>
                      </span>
                    </button>
                    {open && (
                      <div className="border-t border-slate-100 px-10 py-2.5 dark:border-slate-700">
                        {cells.length === 0 ? (
                          <p className="py-1.5 text-xs text-slate-400">
                            该模块还没有按知识点的细分数据。
                          </p>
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
                onClick={() => navigate(composePathForModule(s.module))}
                className={`rounded-lg border p-3 text-left transition-transform hover:scale-[1.02] ${PRIORITY_STYLES[s.priority]}`}
              >
                <div className="flex items-center justify-between">
                  <span className="font-semibold">{EXAM_MODULE_LABELS[s.module]}</span>
                  <span className="text-xs" title={PRIORITY_HINTS[s.priority]}>
                    {PRIORITY_LABELS[s.priority]}
                  </span>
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
            <p className="text-sm text-slate-500">
              还没有作答数据。先去「组卷练习」刷几组题，这里会出现模块画像。
            </p>
          )}
        </div>
      </section>

      {/* 模块正确率 + 趋势 */}
      <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className={CARD_CLASS}>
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
                <Bar
                  yAxisId="left"
                  dataKey="accuracy"
                  name="正确率 %"
                  fill="#3b82f6"
                  radius={[3, 3, 0, 0]}
                />
                <Line yAxisId="right" dataKey="avgTime" name="平均用时 s" stroke="#f97316" />
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div className={CARD_CLASS}>
          <h2 className="mb-2 text-sm font-semibold">
            {trendTarget !== undefined
              ? `${EXAM_MODULE_LABELS[trendTarget.module]} 正确率趋势`
              : '正确率趋势'}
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

      {/* 错因分布（雷达已上移至顶部「能力分析」卡） */}
      <section className={CARD_CLASS}>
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
                className={`chip ${
                  scope === sc ? 'border-blue-500 text-blue-600' : 'border-slate-300'
                }`}
                onClick={() => setScope(sc)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        {errors.length === 0 ? (
          <p className="py-14 text-center text-sm text-slate-400">
            {scope === 'lucky'
              ? '做题时在解析面板把错因标为「蒙对」，蒙对但没把握的题会在这里统计。'
              : '做题后在解析面板标记错因，这里会统计。'}
          </p>
        ) : (
          <div className="h-64">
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
      </section>

      {/* 知识点热力 */}
      <section className={CARD_CLASS}>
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
                        <td
                          key={i}
                          className="border border-slate-200 px-2 py-1.5 text-slate-300 dark:border-slate-600"
                        >
                          —
                        </td>
                      );
                    }
                    return (
                      <td
                        key={i}
                        className="border border-slate-200 px-2 py-1.5 text-center dark:border-slate-600"
                        style={{
                          backgroundColor:
                            cell.accuracy > 0 ? `${accuracyColor(cell.accuracy)}33` : '#f1f5f9'
                        }}
                        title={`${cell.subModule}：${Math.round(cell.accuracy * 100)}%（${cell.answered} 题）`}
                      >
                        <span
                          className="font-medium"
                          style={{ color: accuracyText(cell.accuracy) }}
                        >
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
        {/* F19-9：标签热力（按题目标签聚合，规格要求 sub_module / tags 两个维度） */}
        <h3 className="mb-1 mt-4 text-xs font-semibold text-slate-600 dark:text-slate-300">
          标签热力（按题目标签统计，色越红正确率越低）
        </h3>
        {tagHeat.length === 0 ? (
          <p className="text-xs text-slate-400">暂无标签数据：给题目打上标签后，这里会显示各标签的作答数与正确率。</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[420px] border-collapse text-xs">
              <thead>
                <tr className="text-left text-slate-400">
                  <th className="border border-slate-200 px-2 py-1 font-normal dark:border-slate-600">标签</th>
                  <th className="border border-slate-200 px-2 py-1 font-normal dark:border-slate-600">作答数</th>
                  <th className="border border-slate-200 px-2 py-1 font-normal dark:border-slate-600">正确率</th>
                </tr>
              </thead>
              <tbody>
                {tagHeat.map((row) => (
                  <tr key={row.tag}>
                    <td className="border border-slate-200 px-2 py-1.5 font-medium dark:border-slate-600">
                      {row.tag}
                    </td>
                    <td className="border border-slate-200 px-2 py-1.5 dark:border-slate-600">
                      {row.answered}
                    </td>
                    <td
                      className="border border-slate-200 px-2 py-1.5 text-center dark:border-slate-600"
                      style={{
                        backgroundColor:
                          row.answered === 0 ? '#f1f5f9' : `${accuracyColor(row.accuracy)}33`
                      }}
                    >
                      {row.answered === 0 ? (
                        <span className="text-slate-400">—</span>
                      ) : (
                        <span className="font-medium" style={{ color: accuracyText(row.accuracy) }}>
                          {Math.round(row.accuracy * 100)}%
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* AI 薄弱诊断：真正调用 ai:diagnose（此前只有一个「去配置」的静态提示，功能空转） */}
      <section className={CARD_CLASS}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex items-center gap-1.5 text-sm font-semibold">
            <Sparkles size={15} className="text-blue-500" />
            AI 薄弱诊断
          </h2>
          <div className="flex items-center gap-2">
            {aiReport !== null && (
              <button
                type="button"
                className="btn-ghost px-2 py-1 text-xs"
                onClick={() => {
                  // F-19：剪贴板不可用 / 写入失败时不能再谎报「已复制到剪贴板」
                  const clipboard = navigator.clipboard;
                  if (clipboard === undefined) {
                    setAiMessage('复制失败：当前环境不支持剪贴板，请手动选择文本复制');
                    return;
                  }
                  void clipboard.writeText(aiReport).then(
                    () => setAiMessage('已复制到剪贴板'),
                    () => setAiMessage('复制失败，请手动选择文本复制')
                  );
                }}
              >
                复制
              </button>
            )}
            {aiBusy && (
              <button
                type="button"
                className="btn-outline px-3 py-1 text-xs"
                title="取消所有在途 AI 请求（不再重试、不继续计费）"
                onClick={() => void invoke('ai:cancel', {}).catch(() => undefined)}
              >
                取消请求
              </button>
            )}
            <button
              type="button"
              className="btn-primary px-3 py-1 text-xs"
              disabled={aiBusy}
              onClick={() => void generateAiReport()}
            >
              {aiBusy ? '生成中…' : aiReport !== null ? '重新生成' : '生成诊断报告'}
            </button>
          </div>
        </div>
        <p className="mt-1 text-xs text-slate-400">
          把你的模块正确率、用时、错因分布交给 AI 生成针对性诊断与 7 天复习建议。
          未配置模型时会提示去「设置 → AI 配置」；离线时其余分析功能不受影响。
        </p>

        {aiMessage !== null && (
          <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">{aiMessage}</p>
        )}

        {aiReport !== null && (
          <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm dark:border-slate-600 dark:bg-slate-800/60">
            <div className="mb-2 flex items-center gap-2 text-xs text-slate-400">
              <span>模型：{aiModel !== '' ? aiModel : '—'}</span>
              <span>·</span>
              <span>已存入 AI 分析历史，可在下方查看</span>
            </div>
            <div className="max-w-none">
              <MarkdownView content={aiReport} />
            </div>
          </div>
        )}

        {/* AI 分析历史（此前 ai:analysisHistory 通道完全未被调用） */}
        <details className="mt-3">
          <summary className="cursor-pointer text-xs text-slate-500 hover:text-slate-700 dark:hover:text-slate-300">
            历史 AI 分析记录
          </summary>
          <div className="mt-2 space-y-1.5">
            {aiHistory.length === 0 ? (
              <p className="text-xs text-slate-400">还没有 AI 分析记录。</p>
            ) : (
              aiHistory.map((h) => (
                <button
                  key={h.id}
                  type="button"
                  className="flex w-full items-center gap-2 rounded border border-slate-200 px-2.5 py-1.5 text-left text-xs hover:bg-slate-50 dark:border-slate-600 dark:hover:bg-slate-700/50"
                  onClick={() => {
                    setAiReport(h.outputMarkdown);
                    setAiModel(h.modelUsed);
                    setAiMessage(
                      `已载入历史记录（${new Date(h.createdAt).toLocaleString('zh-CN')}）`
                    );
                  }}
                >
                  <span className="shrink-0 text-slate-400">
                    {new Date(h.createdAt).toLocaleDateString('zh-CN')}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-slate-600 dark:text-slate-300">
                    {h.outputMarkdown.slice(0, 60).replace(/[#*\n]/g, ' ')}
                  </span>
                  <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500 dark:bg-slate-700">
                    {h.modelUsed}
                  </span>
                </button>
              ))
            )}
          </div>
        </details>
      </section>
    </div>
  );
}
