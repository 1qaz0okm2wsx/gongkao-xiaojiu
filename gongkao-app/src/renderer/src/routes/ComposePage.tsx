/**
 * routes/ComposePage.tsx — 智能组卷（提示词 5）：
 * 模块均衡 / 难度梯度 / 弱项强化 / 错题变式 / 真题卷 五种模式 + 避重窗口 + 种子复现。
 */
import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { invoke } from '@renderer/lib/ipc';
import { confirmDialog } from '@renderer/components/common/confirm';
import {
  COMPOSE_MODE_LABELS,
  EXAM_MODULES,
  EXAM_MODULE_LABELS,
  QUESTION_TYPES,
  QUESTION_TYPE_LABELS,
  XINGCE_MODULES
} from '@shared/constants';
import type { ComposeConfig, ComposePoolScope, ComposeResult } from '@shared/types';
import { Plus, Minus } from 'lucide-react';

type Mode = ComposeConfig['mode'];

/** 出题年份选项（对标粉笔「不限 / 近3年 / 近5年 / 近10年」；近 N 年 = 当前年份往前 N 个自然年） */
const CURRENT_YEAR = new Date().getFullYear();
const YEAR_RANGE_OPTIONS: Array<['all' | '3y' | '5y' | '10y', string]> = [
  ['all', '不限'],
  ['3y', '近3年'],
  ['5y', '近5年'],
  ['10y', '近10年']
];
const YEAR_FROM_BY_RANGE: Record<'all' | '3y' | '5y' | '10y', number | undefined> = {
  all: undefined,
  '3y': CURRENT_YEAR - 2,
  '5y': CURRENT_YEAR - 4,
  '10y': CURRENT_YEAR - 9
};

/**
 * 组卷页可选模式：排除「考点专项」与「专题随机」——它们分别以「考点目录」页和
 * 「专题练习」页的知识点选择为入口，本页没有 targets 配置面板，列出来只会静默落回
 * 模块均衡组卷（用户选专题却生成模块均衡练习）。
 */
const COMPOSE_PAGE_MODES: Mode[] = (Object.keys(COMPOSE_MODE_LABELS) as Mode[]).filter(
  (m) => m !== 'sub_module' && m !== 'topic'
);

export function ComposePage(): JSX.Element {
  const navigate = useNavigate();
  // 支持从分析页薄弱卡跳转预选模块（/compose?module=xxx）
  const [searchParams] = useSearchParams();
  const preModule = searchParams.get('module');
  const [mode, setMode] = useState<Mode>('module_balance');
  // 背题模式：只浏览题目与答案，不判分、不记录作答（与粉笔「做题 / 背题」对齐）
  const [studyMode, setStudyMode] = useState(false);
  const [moduleCounts, setModuleCounts] = useState<Record<string, number>>(
    preModule !== null && preModule !== '' ? { [preModule]: 15 } : { verbal: 15 }
  );
  const [total, setTotal] = useState(20);
  const [ratio, setRatio] = useState({ easy: 3, medium: 5, hard: 2 });
  const [gradientModules, setGradientModules] = useState<string[]>([...XINGCE_MODULES]);
  const [excludeDays, setExcludeDays] = useState<string>('30');
  const [yearRange, setYearRange] = useState<'all' | '3y' | '5y' | '10y'>('all');
  /** 题源：专题题库 / 历年试卷 / 自动（专题有题用专题，否则历年试卷） */
  const [poolScope, setPoolScope] = useState<ComposePoolScope>('auto');
  const [poolCounts, setPoolCounts] = useState<{ topic: number; paper: number } | null>(null);
  const [seed, setSeed] = useState('');
  const [mixOriginal, setMixOriginal] = useState(false);
  const [source, setSource] = useState('');
  const [sources, setSources] = useState<string[]>([]);
  const [realExtract, setRealExtract] = useState<'full' | 'byType' | 'byModule'>('full');
  // 真题卷整卷抽取的题目顺序：默认按卷面模块顺序（粉笔整卷体验），可切随机
  const [realOrder, setRealOrder] = useState<'module' | 'shuffle'>('module');
  const [typeCounts, setTypeCounts] = useState<Record<string, number>>({});
  const [duration, setDuration] = useState('');
  const [preview, setPreview] = useState<ComposeResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** 预览请求序号：配置变化后旧预览结果不能覆盖新配置（即使组件没有重挂） */
  const previewSeqRef = useRef(0);

  useEffect(() => {
    const loadSources = async (): Promise<void> => {
      try {
        const res = await invoke('paper:sources', {});
        setSources(res.sources);
        if (res.sources.length > 0 && source === '') setSource(res.sources[0] ?? '');
      } catch (e) {
        setSources([]);
        // 之前静默吞掉会显示「题库中没有带来源的题目」，掩盖真实 IPC 错误
        setError(`读取真题卷来源失败：${e instanceof Error ? e.message : String(e)}`);
      }
    };
    void loadSources();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 题源数量：用于显示「专题题库 N / 历年试卷 M」并在专题为空时自动选择历年试卷
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [topic, paper] = await Promise.all([
          invoke('question:list', { page: 1, pageSize: 1, filters: { scope: 'topic' } }),
          invoke('question:list', { page: 1, pageSize: 1, filters: { scope: 'paper' } })
        ]);
        if (!cancelled) setPoolCounts({ topic: Number(topic.total), paper: Number(paper.total) });
      } catch {
        // 数量只是展示增强；失败时按 auto 处理
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // 任一配置变化都使上一次预览失效：否则用户切换模式后仍看到旧模式的分布，
  // 误以为当前配置就是预览结果。
  useEffect(() => {
    previewSeqRef.current += 1;
    setPreview(null);
    // 旧预览请求可能永远等不到（seq 已失效），必须在这里解除 busy，否则按钮永久禁用
    setBusy(false);
  }, [
    mode,
    studyMode,
    moduleCounts,
    total,
    ratio,
    gradientModules,
    excludeDays,
    yearRange,
    seed,
    mixOriginal,
    source,
    realExtract,
    realOrder,
    typeCounts,
    duration,
    poolScope
  ]);

  const buildConfig = (): ComposeConfig => {
    const seedNum = seed === '' ? undefined : Number.parseInt(seed, 10);
    const daysRaw = excludeDays === '' ? '0' : excludeDays;
    const days = Number.parseInt(daysRaw, 10);
    const yearFrom = YEAR_FROM_BY_RANGE[yearRange];
    switch (mode) {
      case 'module_balance':
        return { mode, moduleCounts, yearFrom, excludeRecentDays: Number.isFinite(days) ? days : 0, seed: seedNum, poolScope };
      case 'difficulty_gradient':
        return {
          mode,
          totalQuestions: total,
          ratio,
          modules: gradientModules as Array<(typeof XINGCE_MODULES)[number]>,
          yearFrom,
          poolScope,
          excludeRecentDays: Number.isFinite(days) ? days : 0,
          seed: seedNum
        };
      case 'weakness':
        return { mode, totalQuestions: total, weaknesses: [], yearFrom, excludeRecentDays: Number.isFinite(days) ? days : 0, seed: seedNum, poolScope };
      case 'wrong_variation':
        return {
          mode,
          totalQuestions: total,
          wrongQuestionIds: [],
          includeOriginal: mixOriginal,
          // 错题本身就是「最近答错」的题：默认避重 30 天会把变式候选也全部排除，
          // 导致错题变式组卷抽不到题；该模式默认不避重。
          excludeRecentDays: 0,
          seed: seedNum,
          poolScope
        };
      case 'real_paper': {
        if (source.trim() === '') {
          throw new Error('题库中没有可用的真题卷来源，请先导入带来源的题目');
        }
        const base = {
          mode,
          source,
          // 整卷抽取按用户选择分节/洗牌；按题型/按模块抽取的顺序由配置本身决定
          order: realExtract === 'full' ? realOrder : undefined,
          // 真题卷要复现整卷：默认避重 30 天会让「再做一次」抽不齐题
          excludeRecentDays: 0,
          seed: seedNum
        };
        if (realExtract === 'byType') {
          const byType: Record<string, number> = {};
          for (const [t, c] of Object.entries(typeCounts)) {
            if (Number.isFinite(c) && c > 0) byType[t] = Math.floor(c);
          }
          return { ...base, byType } as ComposeConfig;
        }
        if (realExtract === 'byModule') {
          const byModule = Object.entries(moduleCounts)
            .filter(([m, c]) => (EXAM_MODULES as readonly string[]).includes(m) && Number.isFinite(c) && c > 0)
            .map(([m, c]) => ({ module: m as (typeof EXAM_MODULES)[number], count: Math.floor(c) }));
          return { ...base, byModule } as ComposeConfig;
        }
        return base;
      }
      default:
        return { mode: 'module_balance', moduleCounts, yearFrom: YEAR_FROM_BY_RANGE[yearRange], excludeRecentDays: Number.isFinite(days) ? days : 0, seed: seedNum, poolScope };
    }
  };

  /** 弱项强化 / 错题变式：由主进程基于分析结果补全输入 */
  const buildServerConfig = async (): Promise<ComposeConfig> => {
    if (mode === 'weakness') {
      const res = await invoke('analytics:moduleSummary', {});
      const weaknesses = res.summaries
        .filter((s) => s.answered > 0)
        .map((s) => ({
          module: s.module,
          accuracy: s.accuracy,
          avgTimeSeconds: s.avgTime,
          answered: s.answered // 样本量透传给组卷引擎：不足时降权
        }));
      if (weaknesses.length === 0) {
        throw new Error('还没有答题数据，弱项强化需要先做过一些练习（可改用其他组卷模式）');
      }
      const base = buildConfig();
      if (base.mode === 'weakness') {
        return { ...base, weaknesses };
      }
      return base;
    }
    if (mode === 'wrong_variation') {
      const res = await invoke('paper:wrongPool', { limit: 500 });
      if (res.questionIds.length === 0) {
        throw new Error('没有可用的错题记录（近期没有答错的题）');
      }
      const base = buildConfig();
      if (base.mode === 'wrong_variation') {
        return { ...base, wrongQuestionIds: res.questionIds };
      }
      return base;
    }
    return buildConfig();
  };

  const doPreview = async (): Promise<void> => {
    const seq = ++previewSeqRef.current;
    setError(null);
    setBusy(true);
    try {
      const config = await buildServerConfig();
      const res = await invoke('paper:compose', config);
      // 请求期间配置变化：丢弃旧模式的分布，否则用户看到的预览与当前配置不符
      if (seq !== previewSeqRef.current) return;
      setPreview(res);
    } catch (e) {
      if (seq === previewSeqRef.current) {
        setError(e instanceof Error ? e.message : String(e));
        setPreview(null);
      }
    } finally {
      if (seq === previewSeqRef.current) setBusy(false);
    }
  };

  const doStart = async (): Promise<void> => {
    setError(null);
    setBusy(true);
    try {
      const config = await buildServerConfig();
      const minutes = studyMode || duration === '' ? undefined : Number.parseInt(duration, 10);
      if (minutes !== undefined && Number.isFinite(minutes) && minutes > 0 && minutes < 2) {
        throw new Error('倒计时最低 2 分钟');
      }
      const durationSeconds =
        minutes !== undefined && Number.isFinite(minutes) && minutes > 0
          ? minutes * 60
          : undefined;
      const res = await invoke('paper:composeAndStart', {
        ...config,
        durationSeconds,
        studyMode
      });
      // 组卷警告（题量不足/突破软上限/避重排除等）不能静默丢弃：
      // 开卷前让用户确认，取消则删除刚创建的空会话，避免历史里留下孤儿记录。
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
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const patchModuleCount = (m: string, delta: number): void => {
    setModuleCounts((prev) => {
      const next = { ...prev };
      const v = (next[m] ?? 0) + delta;
      if (v <= 0) delete next[m];
      else next[m] = v;
      return next;
    });
  };

  return (
    <div className="mx-auto max-w-3xl space-y-5 p-6">
      <h1 className="text-xl font-bold">智能组卷</h1>

      <div className="card p-4">
        <div className="flex flex-wrap gap-2">
          {COMPOSE_PAGE_MODES.map((m) => (
            <button
              key={m}
              type="button"
              className={`chip px-3 py-1.5 ${mode === m ? 'border-blue-500 bg-blue-50 text-blue-600 dark:bg-blue-900/40' : 'border-slate-300'}`}
              onClick={() => setMode(m)}
            >
              {COMPOSE_MODE_LABELS[m]}
            </button>
          ))}
        </div>

          <div className="mt-4 space-y-3">
          {/* 题源：专题题库 / 历年试卷。专题为空时自动从历年试卷随机抽题 */}
          {mode !== 'real_paper' && (
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <span className="w-20 shrink-0">题源</span>
              <div className="flex flex-wrap gap-2" role="group" aria-label="题源">
                {(
                  [
                    ['auto', `自动（${(poolCounts?.topic ?? 0) > 0 ? '专题题库' : '历年试卷'}）`],
                    ['topic', `专题题库${poolCounts !== null ? ` ${poolCounts.topic}` : ''}`],
                    ['paper', `历年试卷${poolCounts !== null ? ` ${poolCounts.paper}` : ''}`]
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    disabled={value === 'topic' && poolCounts !== null && poolCounts.topic === 0}
                    className={`chip px-3 py-1 disabled:cursor-not-allowed disabled:opacity-50 ${
                      poolScope === value
                        ? 'border-blue-500 bg-blue-50 text-blue-600 dark:bg-blue-900/40'
                        : 'border-slate-300'
                    }`}
                    onClick={() => setPoolScope(value)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <span className="text-xs text-slate-400">
                {poolCounts !== null && poolCounts.topic === 0
                  ? '专题题库为空，本次从历年试卷随机抽题'
                  : '专题有题时自动用专题；也可手动选历年试卷'}
              </span>
            </div>
          )}

          {/* 出题模式：做题（默认）/ 背题（直接展示答案与解析，不判分、不计时） */}
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <span className="w-20 shrink-0">出题模式</span>
            <div className="flex gap-2" role="group" aria-label="出题模式">
              <button
                type="button"
                aria-pressed={!studyMode}
                className={`chip px-4 py-1.5 ${!studyMode ? 'border-blue-500 bg-blue-50 text-blue-600 dark:bg-blue-900/40' : 'border-slate-300 text-slate-500 dark:border-slate-600'}`}
                onClick={() => setStudyMode(false)}
              >
                做题
              </button>
              <button
                type="button"
                aria-pressed={studyMode}
                className={`chip px-4 py-1.5 ${studyMode ? 'border-blue-500 bg-blue-50 text-blue-600 dark:bg-blue-900/40' : 'border-slate-300 text-slate-500 dark:border-slate-600'}`}
                onClick={() => setStudyMode(true)}
              >
                背题
              </button>
            </div>
            <span className="text-xs text-slate-400">
              {studyMode
                ? '直接展示正确答案与解析，不判分、不计时、不记录作答'
                : '按正常做题流程作答、判分并记录统计'}
            </span>
          </div>

          {/* 出题年份（对标粉笔自定义刷题面板；对按模块 / 难度 / 弱项模式生效） */}
          {(mode === 'module_balance' || mode === 'difficulty_gradient' || mode === 'weakness') && (
            <div className="flex items-center gap-3 text-sm">
              <span className="w-20 shrink-0">出题年份</span>
              <div className="flex flex-wrap gap-2">
                {YEAR_RANGE_OPTIONS.map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    className={`chip px-3 py-1 ${yearRange === value ? 'border-blue-500 bg-blue-50 text-blue-600 dark:bg-blue-900/40' : 'border-slate-300'}`}
                    onClick={() => setYearRange(value)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {mode === 'module_balance' && (
            <div>
              <div className="mb-1 flex items-center justify-between">
                <span className="text-xs text-slate-400">统一题量（一键设置全部行测模块，再单独微调）</span>
                <button type="button" className="btn-ghost px-2 py-0.5 text-xs" onClick={() => setModuleCounts({})}>
                  清空
                </button>
              </div>
              <div className="mb-2 flex flex-wrap gap-1.5">
                {[5, 10, 15, 20, 25, 30].map((n) => {
                  const uniform = XINGCE_MODULES.every((m) => (moduleCounts[m] ?? 0) === n);
                  return (
                    <button
                      key={n}
                      type="button"
                      className={`chip px-4 py-1.5 ${
                        uniform ? 'border-blue-500 bg-blue-50 text-blue-600 dark:bg-blue-900/40' : 'border-slate-300'
                      }`}
                      onClick={() =>
                        setModuleCounts(Object.fromEntries(XINGCE_MODULES.map((m) => [m, n])))
                      }
                    >
                      {n}
                    </button>
                  );
                })}
              </div>
              <div className="mb-1 text-xs text-slate-400">各模块题量</div>
              <div className="space-y-1.5">
                {XINGCE_MODULES.map((m) => (
                  <div key={m} className="flex items-center gap-3 text-sm">
                    <span className="w-20">{EXAM_MODULE_LABELS[m]}</span>
                    <button type="button" className="btn-outline px-2 py-0.5" onClick={() => patchModuleCount(m, -5)}>
                      <Minus size={12} />
                    </button>
                    <span className="w-10 text-center font-medium">{moduleCounts[m] ?? 0}</span>
                    <button type="button" className="btn-outline px-2 py-0.5" onClick={() => patchModuleCount(m, 5)}>
                      <Plus size={12} />
                    </button>
                  </div>
                ))}
              </div>
              <p className="mt-1 text-xs text-slate-400">同一知识点不超过该模块题量的 40%，尽量均匀分布。</p>
            </div>
          )}

          {mode === 'difficulty_gradient' && (
            <div className="space-y-2">
              <div className="flex items-center gap-3 text-sm">
                <span className="w-20">总题量</span>
                <input
                  type="number"
                  className="input w-24"
                  min={1}
                  max={500}
                  value={total}
                  onChange={(e) => setTotal(Math.max(1, Math.min(500, Number.parseInt(e.target.value, 10) || 1)))}
                />
              </div>
              <div className="flex items-center gap-3 text-sm">
                <span className="w-20">易:中:难</span>
                {(['easy', 'medium', 'hard'] as const).map((k) => (
                  <input
                    key={k}
                    type="number"
                    className="input w-16"
                    min={0}
                    value={ratio[k]}
                    onChange={(e) =>
                    setRatio((r) => ({
                      ...r,
                      [k]: Math.max(0, Math.min(100, Number.parseInt(e.target.value, 10) || 0))
                    }))
                  }
                  />
                ))}
                <span className="text-xs text-slate-400">（1–2 易 / 3 中 / 4–5 难）</span>
              </div>
              <div className="text-sm">
                <span className="mr-2 w-20 inline-block">模块范围</span>
                <div className="mt-1 flex flex-wrap gap-1.5">
                  {XINGCE_MODULES.map((m) => {
                    const active = gradientModules.includes(m);
                    return (
                      <button
                        key={m}
                        type="button"
                        className={`chip ${active ? 'border-blue-500 text-blue-600' : 'border-slate-300 text-slate-400'}`}
                        onClick={() =>
                          setGradientModules((prev) =>
                            active ? prev.filter((x) => x !== m) : [...prev, m]
                          )
                        }
                      >
                        {EXAM_MODULE_LABELS[m]}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {(mode === 'weakness' || mode === 'wrong_variation') && (
            <>
              <div className="flex items-center gap-3 text-sm">
              <span className="w-20">总题量</span>
              <input
                type="number"
                className="input w-24"
                min={1}
                max={500}
                value={total}
                onChange={(e) => setTotal(Math.max(1, Math.min(500, Number.parseInt(e.target.value, 10) || 1)))}
              />
              <span className="text-xs text-slate-400">
                {mode === 'weakness'
                  ? '按分析页的模块正确率自动加权（正确率越低权重越高）'
                  : '从错题记录出发，优先抽同知识点的变式题'}
              </span>
            </div>
            {mode === 'wrong_variation' && (
              <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
                <input
                  type="checkbox"
                  checked={mixOriginal}
                  onChange={(e) => setMixOriginal(e.target.checked)}
                />
                混入原错题重做（粉笔同款：先重做原题，再做变式题）
              </label>
            )}
            </>
          )}

          {mode === 'real_paper' && (
            <div className="space-y-3 text-sm">
              <div className="flex items-center gap-3">
                <span className="w-20 shrink-0">真题卷</span>
                <select className="input w-64" value={source} onChange={(e) => setSource(e.target.value)}>
                  {sources.length === 0 && <option value="">（题库中没有带来源的题目）</option>}
                  {sources.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex items-center gap-3">
                <span className="w-20 shrink-0">抽取方式</span>
                <div className="flex gap-2">
                  {(['full', 'byType', 'byModule'] as const).map((m) => (
                    <label
                      key={m}
                      className={`chip ${realExtract === m ? 'border-blue-500 text-blue-600' : 'border-slate-300'}`}
                    >
                      <input
                        type="radio"
                        name="real-extract"
                        className="mr-1"
                        checked={realExtract === m}
                        onChange={() => setRealExtract(m)}
                      />
                      {m === 'full' ? '整卷' : m === 'byType' ? '按题型' : '按模块'}
                    </label>
                  ))}
                </div>
              </div>
              {realExtract === 'full' && (
                <div className="flex flex-wrap items-center gap-3">
                  <span className="w-20 shrink-0">题目顺序</span>
                  <div className="flex gap-2">
                    {(
                      [
                        ['module', '按卷面顺序'],
                        ['shuffle', '随机顺序']
                      ] as const
                    ).map(([v, label]) => (
                      <button
                        key={v}
                        type="button"
                        className={`chip ${realOrder === v ? 'border-blue-500 text-blue-600' : 'border-slate-300'}`}
                        onClick={() => setRealOrder(v)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <span className="text-xs text-slate-400">
                    按卷面顺序：政治理论 → 常识 → 言语 → 数量 → 判断 → 资料（节内随机）
                  </span>
                </div>
              )}
              {realExtract === 'byType' && (
                <div className="grid grid-cols-2 gap-2 md:grid-cols-3">
                  {QUESTION_TYPES.map((t) => (
                    <div key={t} className="flex items-center gap-2">
                      <span className="w-24 truncate text-slate-500" title={QUESTION_TYPE_LABELS[t]}>
                        {QUESTION_TYPE_LABELS[t]}
                      </span>
                      <input
                        type="number"
                        className="input w-20"
                        min={0}
                        max={500}
                        value={typeCounts[t] ?? 0}
                        onChange={(e) =>
                          setTypeCounts((c) => ({
                            ...c,
                            [t]: Math.max(0, Math.min(500, Number.parseInt(e.target.value, 10) || 0))
                          }))
                        }
                      />
                    </div>
                  ))}
                </div>
              )}
              {realExtract === 'byModule' && (
                <div className="grid grid-cols-2 gap-2 md:grid-cols-3">
                  {XINGCE_MODULES.map((m) => (
                    <div key={m} className="flex items-center gap-2">
                      <span className="w-24 truncate text-slate-500" title={EXAM_MODULE_LABELS[m]}>
                        {EXAM_MODULE_LABELS[m]}
                      </span>
                      <input
                        type="number"
                        className="input w-20"
                        min={0}
                        max={500}
                        value={moduleCounts[m] ?? 0}
                        onChange={(e) =>
                          setModuleCounts((c) => ({
                            ...c,
                            [m]: Math.max(0, Math.min(500, Number.parseInt(e.target.value, 10) || 0))
                          }))
                        }
                      />
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-4 border-t border-slate-200 pt-3 text-sm dark:border-slate-600">
            <label className="flex items-center gap-2">
              <span className="text-slate-500">避重窗口</span>
              <input
                type="number"
                className="input w-20"
                min={0}
                max={3650}
                value={excludeDays}
                onChange={(e) =>
                  setExcludeDays(
                    String(Math.max(0, Math.min(3650, Number.parseInt(e.target.value, 10) || 0)))
                  )
                }
              />
              <span className="text-xs text-slate-400">天（0 = 不避重）</span>
            </label>
            <label className="flex items-center gap-2">
              <span className="text-slate-500">随机种子</span>
              <input
                className="input w-28"
                placeholder="留空随机"
                value={seed}
                onChange={(e) => setSeed(e.target.value.replace(/\D/g, ''))}
              />
            </label>
            {!studyMode && (
              <label className="flex items-center gap-2">
                <span className="text-slate-500">倒计时</span>
                <input
                  className="input w-24"
                  placeholder="分钟"
                  value={duration}
                  onChange={(e) =>
                    setDuration(
                      String(Math.max(0, Math.min(1440, Number.parseInt(e.target.value, 10) || 0)))
                    )
                  }
                />
                <span className="text-xs text-slate-400">（留空正计时；最低 2 分钟）</span>
              </label>
            )}
            {studyMode && <span className="text-xs text-slate-400">背题模式不计时</span>}
          </div>
        </div>
      </div>

      {error !== null && (
        <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-300">
          {error}
        </div>
      )}

      {preview !== null && (
        <div className="card p-4 text-sm">
          <h3 className="mb-2 font-semibold">组卷预览（{preview.questionIds.length} 题）</h3>
          <div className="grid grid-cols-2 gap-4">
            <div>
              <div className="mb-1 text-xs text-slate-400">模块分布</div>
              <ul className="space-y-0.5">
                {Object.entries(preview.meta.moduleDistribution).map(([m, c]) => (
                  <li key={m}>
                    {EXAM_MODULE_LABELS[m as keyof typeof EXAM_MODULE_LABELS] ?? m}：{c} 题
                  </li>
                ))}
              </ul>
            </div>
            <div>
              <div className="mb-1 text-xs text-slate-400">难度分布 / 预估用时</div>
              <ul className="space-y-0.5">
                {Object.entries(preview.meta.difficultyDistribution).map(([d, c]) => (
                  <li key={d}>{d === 'easy' ? '易' : d === 'medium' ? '中' : '难'}：{c} 题</li>
                ))}
                <li>预估 {Math.round(preview.meta.totalTimeEstimateSeconds / 60)} 分钟</li>
              </ul>
            </div>
          </div>
          {preview.meta.warnings.length > 0 && (
            <ul className="mt-2 space-y-0.5 rounded bg-amber-50 p-2 text-xs text-amber-700 dark:bg-amber-900/30 dark:text-amber-300">
              {preview.meta.warnings.map((w, i) => (
                <li key={i}>⚠ {w}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div className="flex gap-3">
        <button type="button" className="btn-outline" disabled={busy} onClick={() => void doPreview()}>
          预览组卷
        </button>
        <button type="button" className="btn-primary" disabled={busy} onClick={() => void doStart()}>
          {studyMode ? '开始背题' : '直接开始练习'}
        </button>
      </div>
    </div>
  );
}
