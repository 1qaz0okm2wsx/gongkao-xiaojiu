/**
 * components/practice/ComposeDialog.tsx — 首页「智能组卷」设置弹窗。
 *
 * 点击首页智能组卷卡后直接在这里完成：题源、出题年份、各模块题量、
 * 避重窗口与随机种子；可以预览组卷结果，确认后直接进入做题，不再单独跳组卷页。
 *
 * 默认从「历年试卷/题库/行测」全部 7,474 套源 JSON 随机抽题，不要求事先导入题库；
 * 只有被抽中的题目才写入数据库并挂到隐藏组卷试卷上，专项题库仍保持 0。
 */
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Minus, Plus } from 'lucide-react';
import { invoke } from '@renderer/lib/ipc';
import { useFocusTrap } from '@renderer/lib/focusTrap';
import { confirmDialog } from '@renderer/components/common/confirm';
import { EXAM_MODULE_LABELS, SHENLUN_MODULES } from '@shared/types';
import type { ComposePoolScope } from '@shared/types';
import { buildSubModuleCounts } from '@renderer/lib/composeTargets';

export type ComposeSection = 'xingce' | 'shenlun';
export type ComposeYearRange = 'all' | '3y' | '5y' | '10y';

const CURRENT_YEAR = new Date().getFullYear();
const YEAR_OPTIONS: ReadonlyArray<[ComposeYearRange, string]> = [
  ['all', '不限'],
  ['3y', '近3年'],
  ['5y', '近5年'],
  ['10y', '近10年']
];

/** 与粉笔口径一致：近 N 年 = 当前年份往前 N 个自然年（含当年） */
function yearFromOf(range: ComposeYearRange): number | undefined {
  if (range === 'all') return undefined;
  if (range === '3y') return CURRENT_YEAR - 2;
  return CURRENT_YEAR - (range === '5y' ? 4 : 9);
}

/** 粉笔行测卷面结构：政治 20 / 常识 15 / 言语 30 / 数量 10 / 判断 35 / 资料 20，共 130 题 */
const XINGCE_MODULE_ORDER = [
  'political_theory',
  'common_knowledge',
  'verbal',
  'quantitative',
  'judgment',
  'data_analysis'
] as const;

const XINGCE_FULL_COUNTS: Record<string, number> = {
  political_theory: 20,
  common_knowledge: 15,
  verbal: 30,
  quantitative: 10,
  judgment: 35,
  data_analysis: 20
};

const SHENLUN_COUNTS: Record<string, number> = Object.fromEntries(
  SHENLUN_MODULES.map((module) => [module, 1])
) as Record<string, number>;

const UNIFORM_COUNTS = [5, 10, 15, 20, 25, 30] as const;
const MAX_MODULE_COUNT = 500;

function moduleLabel(module: string): string {
  return EXAM_MODULE_LABELS[module as keyof typeof EXAM_MODULE_LABELS] ?? module;
}

export function ComposeDialog({
  open,
  section,
  initialRange = 'all',
  onClose
}: {
  open: boolean;
  section: ComposeSection;
  initialRange?: ComposeYearRange;
  onClose: () => void;
}): JSX.Element | null {
  const navigate = useNavigate();
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(open, dialogRef);
  const [year, setYear] = useState<ComposeYearRange>(initialRange);
  const [poolScope, setPoolScope] = useState<ComposePoolScope>('paper');
  const [poolCounts, setPoolCounts] = useState<{ topic: number; paper: number; paperUnit: string } | null>(
    null
  );
  const [moduleCounts, setModuleCounts] = useState<Record<string, number>>(() =>
    section === 'xingce' ? { ...XINGCE_FULL_COUNTS } : { ...SHENLUN_COUNTS }
  );
  const [excludeDays, setExcludeDays] = useState('30');
  const [seed, setSeed] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ total: number; distribution: Record<string, number> } | null>(
    null
  );
  // busy 的 setState 是异步的：快速双击仍会创建两套会话，入口用同步 ref 拦截
  const startingRef = useRef(false);
  const previewSeqRef = useRef(0);

  const moduleOrder: readonly string[] =
    section === 'xingce' ? XINGCE_MODULE_ORDER : SHENLUN_MODULES;

  useEffect(() => {
    if (!open) return;
    setYear(initialRange);
    setError(null);
    setNotice(null);
    setPreview(null);
    setSeed('');
    setExcludeDays('30');
    setPoolScope(section === 'xingce' ? 'paper' : 'auto');
    setModuleCounts(section === 'xingce' ? { ...XINGCE_FULL_COUNTS } : { ...SHENLUN_COUNTS });
  }, [open, initialRange, section]);

  // 题源数量：历年试卷数量取源题库 catalog 的套数（不是数据库里已导入多少题）
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setPoolCounts(null);
    void (async () => {
      try {
        const topic = await invoke('question:list', {
          page: 1,
          pageSize: 1,
          filters: { scope: 'topic' }
        });
        if (cancelled) return;
        if (section === 'xingce') {
          const library = await invoke('source:stats', {}).catch(() => null);
          if (cancelled) return;
          const sourcePapers = library?.available === true ? Number(library.totalPapers) : 0;
          setPoolCounts({ topic: Number(topic.total), paper: sourcePapers, paperUnit: '套' });
        } else {
          const paper = await invoke('question:list', {
            page: 1,
            pageSize: 1,
            filters: { scope: 'paper' }
          });
          if (cancelled) return;
          setPoolCounts({ topic: Number(topic.total), paper: Number(paper.total), paperUnit: '题' });
        }
      } catch {
        // 数量只做展示；失败时仍按后端 auto 逻辑
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, section]);

  // 任何配置变化都让旧预览失效；如果只是预览占用 busy，立即释放，
// 否则旧请求的 finally 会因序号过期而不执行 setBusy(false)，弹窗会永久卡在“组卷中”。
  useEffect(() => {
    previewSeqRef.current += 1;
    setPreview(null);
    setNotice(null);
    if (!startingRef.current) setBusy(false);
  }, [moduleCounts, year, poolScope, excludeDays, seed]);

  if (!open) return null;

  const shenlunLocked = section === 'shenlun';
  const effectiveModuleCounts = shenlunLocked ? SHENLUN_COUNTS : moduleCounts;
  const totalQuestions = shenlunLocked
    ? SHENLUN_MODULES.length
    : moduleOrder.reduce(
        (sum, module) => sum + Math.max(0, Math.floor(moduleCounts[module] ?? 0)),
        0
      );

  const setModuleCount = (module: string, value: number): void => {
    setModuleCounts((prev) => ({
      ...prev,
      [module]: Math.max(0, Math.min(MAX_MODULE_COUNT, Math.floor(value)))
    }));
  };

  const uniform = (value: number): void => {
    const next: Record<string, number> = {};
    for (const module of moduleOrder) next[module] = value;
    setModuleCounts(next);
  };

  const buildConfig = (): {
    mode: 'module_balance';
    moduleCounts: Record<string, number>;
    yearFrom: number | undefined;
    excludeRecentDays: number;
    avoidDone: boolean;
    strictCount: boolean;
    subModuleCounts?: Record<string, Record<string, number>>;
    seed?: number;
    poolScope: ComposePoolScope;
  } => {
    const days = excludeDays.trim() === '' ? 0 : Number.parseInt(excludeDays, 10);
    if (!Number.isFinite(days) || days < 0) throw new Error('避重窗口必须是非负整数天数');
    const seedText = seed.trim();
    const seedValue = seedText === '' ? undefined : Number(seedText);
    if (seedValue !== undefined && (!Number.isInteger(seedValue) || seedText.startsWith('-'))) {
      throw new Error('随机种子必须是非负整数');
    }
    const counts = Object.fromEntries(
      moduleOrder
        .map(
          (module) =>
            [module, Math.max(0, Math.floor(effectiveModuleCounts[module] ?? 0))] as const
        )
        .filter(([, count]) => count > 0)
    );
    if (Object.keys(counts).length === 0) throw new Error('请至少给一个模块设置题量');
    return {
      mode: 'module_balance',
      moduleCounts: counts,
      yearFrom: yearFromOf(year),
      excludeRecentDays: days,
      // 智能组卷：尽量避开做过的题，题量必须精确；不足时服务端会先放宽避重再报错。
      avoidDone: true,
      strictCount: true,
      ...(section === 'xingce' ? { subModuleCounts: buildSubModuleCounts(counts) } : {}),
      ...(seedValue === undefined ? {} : { seed: seedValue }),
      poolScope
    };
  };

  const previewCompose = async (): Promise<void> => {
    if (startingRef.current) return;
    if (section === 'shenlun') {
      // 申论预览没有“从已入库题池抽样”的意义：题库可能还没载入。
      // 不在这里触发导入，避免预览就写数据库；开始做题时才按需载入 5 题。
      setError(null);
      setPreview(null);
      setNotice('申论固定 5 题；点击「开始做题」后才会按需载入本场题目，预览不提前写入数据库。');
      return;
    }
    setError(null);
    setNotice(null);
    const seq = ++previewSeqRef.current;
    try {
      const config = buildConfig();
      setBusy(true);
      setNotice('正在从历年试卷 JSON 中随机抽题…');
      const res = await invoke('paper:compose', config);
      if (seq !== previewSeqRef.current) return;
      setPreview({
        total: res.questionIds.length,
        distribution: res.meta.moduleDistribution
      });
      setNotice(
        res.meta.warnings.length > 0
          ? `预览完成，但${res.meta.warnings.join('；')}`
          : `预览完成：共 ${res.questionIds.length} 题`
      );
    } catch (e) {
      if (seq === previewSeqRef.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === previewSeqRef.current) setBusy(false);
    }
  };

  const generate = async (): Promise<void> => {
    if (startingRef.current) return;
    startingRef.current = true;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const config = buildConfig();
      const res = await invoke('paper:composeAndStart', {
        ...config,
        // 智能组卷按试卷类考试处理：120 分钟倒计时，交卷后统一判分。
        durationSeconds: 120 * 60,
        gradingMode: 'deferred'
      });
      if (res.warnings.length > 0) {
        const proceed = await confirmDialog({
          title: '组卷提示',
          message: `${res.warnings.join('\n')}\n\n是否仍按当前结果开始练习？`,
          confirmText: '开始练习',
          cancelText: '返回调整'
        });
        if (!proceed) {
          // 未开练的空白场次不能留在练习历史里
          await invoke('session:delete', { ids: [res.sessionId] }).catch(() => undefined);
          return;
        }
      }
      onClose();
      navigate(`/practice/${res.sessionId}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      startingRef.current = false;
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="智能组卷设置"
        className="max-h-[92vh] w-full max-w-2xl overflow-auto rounded-xl bg-white p-6 shadow-xl dark:bg-slate-800"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="text-base font-semibold text-slate-800 dark:text-slate-100">智能组卷</h2>
        <p className="mt-1 text-xs text-slate-400">
          {section === 'xingce'
            ? `模块均衡组卷 · 默认从历年试卷${
                poolCounts !== null && poolCounts.paperUnit === '套' && poolCounts.paper > 0
                  ? `全部 ${poolCounts.paper.toLocaleString('en-US')} 套`
                  : '全部'
              } JSON 中随机抽题，无需先导入题库`
            : '申论 · 5 个模块各 1 题，默认从已导入的申论历年试卷抽取'}
        </p>

        {/* 题源 */}
        <div className="mt-5 flex flex-wrap items-center gap-3 text-sm">
          <span className="w-16 shrink-0 text-slate-500">题源</span>
          <div className="flex flex-wrap items-center gap-2" role="group" aria-label="题源">
            {(
              [
                ['auto', '自动（历年试卷）'],
                ['topic', `专题题库${poolCounts !== null ? ` ${poolCounts.topic} 题` : ''}`],
                [
                  'paper',
                  `历年试卷${poolCounts !== null ? ` ${poolCounts.paper} ${poolCounts.paperUnit}` : ''}`
                ]
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                disabled={busy || (value === 'topic' && (poolCounts?.topic ?? 0) === 0)}
                onClick={() => setPoolScope(value)}
                className={`rounded-full border px-3 py-1 text-xs disabled:cursor-not-allowed disabled:opacity-50 ${
                  poolScope === value
                    ? 'border-[#4775FE] bg-blue-50 font-medium text-[#4775FE] dark:bg-blue-900/30 dark:text-blue-300'
                    : 'border-slate-200 text-slate-500 dark:border-slate-600 dark:text-slate-300'
                }`}
              >
                {label}
              </button>
            ))}
            {section === 'xingce' && poolScope === 'paper' && (
              <span className="text-[11px] text-slate-400">全部源卷 JSON 直接参与抽题，不需要先导入</span>
            )}
          </div>
        </div>

        {/* 出题年份 */}
        <div className="mt-4 flex flex-wrap items-center gap-3 text-sm">
          <span className="w-16 shrink-0 text-slate-500">出题年份</span>
          <div className="flex flex-wrap gap-2">
            {YEAR_OPTIONS.map(([value, label]) => (
              <button
                key={value}
                type="button"
                disabled={busy}
                aria-pressed={year === value}
                onClick={() => setYear(value)}
                className={`rounded-full border px-4 py-1 text-xs ${
                  year === value
                    ? 'border-[#4775FE] bg-blue-50 font-medium text-[#4775FE] dark:bg-blue-900/30 dark:text-blue-300'
                    : 'border-slate-200 text-slate-500 dark:border-slate-600 dark:text-slate-300'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {shenlunLocked ? (
          <div className="mt-5 rounded-lg border border-blue-200 bg-blue-50 px-3 py-3 text-sm text-blue-700 dark:border-blue-800 dark:bg-blue-900/30 dark:text-blue-300">
            <p className="font-medium">申论固定 5 题考试</p>
            <p className="mt-1 text-xs leading-5">
              5 个模块各 1 题，交卷后按「第 1 题 10 分 / 中间三题按字数 10–15·15–20·20–25 / 第 5 题 35 分」合计 100 分。
              题量不可修改；开始做题时会按需载入本场需要的题目。
            </p>
          </div>
        ) : (
          <>
            {/* 统一题量 */}
            <div className="mt-5">
              <div className="mb-2 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                <span>统一题量（一键设置全部模块，再单独微调）</span>
                <button
                  type="button"
                  className="text-[11px] text-[#4775FE] hover:underline"
                  disabled={busy}
                  onClick={() => setModuleCounts({ ...XINGCE_FULL_COUNTS })}
                >
                  恢复卷面题量
                </button>
              </div>
              <div className="flex flex-wrap gap-2">
                {UNIFORM_COUNTS.map((value) => (
                  <button
                    key={value}
                    type="button"
                    disabled={busy}
                    onClick={() => uniform(value)}
                    className="rounded-full border border-slate-200 px-3 py-1 text-xs text-slate-500 hover:border-blue-300 hover:text-[#4775FE] disabled:opacity-60 dark:border-slate-600 dark:text-slate-300"
                  >
                    {value}
                  </button>
                ))}
              </div>
            </div>

            {/* 各模块题量 */}
            <div className="mt-4 rounded-lg border border-slate-200 p-3 dark:border-slate-700">
              <div className="mb-1 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                <span>各模块题量</span>
                <span>合计 {totalQuestions} 题</span>
              </div>
              <div className="divide-y divide-slate-100 dark:divide-slate-700/60">
                {moduleOrder.map((module) => {
                  const count = Math.max(0, Math.floor(moduleCounts[module] ?? 0));
                  return (
                    <div key={module} className="flex items-center gap-3 py-1.5 text-sm">
                      <span className="flex-1 text-slate-600 dark:text-slate-300">
                        {moduleLabel(module)}
                      </span>
                      <button
                        type="button"
                        aria-label={`减少${moduleLabel(module)}题量`}
                        disabled={busy || count <= 0}
                        onClick={() => setModuleCount(module, count - 5)}
                        className="flex h-6 w-6 items-center justify-center rounded border border-slate-200 text-slate-500 disabled:opacity-40 dark:border-slate-600"
                      >
                        <Minus size={12} />
                      </button>
                      <input
                        type="number"
                        aria-label={`${moduleLabel(module)}题量`}
                        className="input w-16 py-1 text-center text-xs"
                        min={0}
                        max={MAX_MODULE_COUNT}
                        disabled={busy}
                        value={count}
                        onChange={(e) => setModuleCount(module, Number.parseInt(e.target.value, 10) || 0)}
                      />
                      <button
                        type="button"
                        aria-label={`增加${moduleLabel(module)}题量`}
                        disabled={busy || count >= MAX_MODULE_COUNT}
                        onClick={() => setModuleCount(module, count + 5)}
                        className="flex h-6 w-6 items-center justify-center rounded border border-slate-200 text-slate-500 disabled:opacity-40 dark:border-slate-600"
                      >
                        <Plus size={12} />
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          </>
        )}

        {/* 避重窗口 / 随机种子 */}
        <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2 text-sm">
          <label className="flex items-center gap-2 text-slate-500">
            避重窗口
            <input
              className="input w-16 py-1 text-center text-xs"
              value={excludeDays}
              disabled={busy}
              onChange={(e) => setExcludeDays(e.target.value)}
              inputMode="numeric"
            />
            天（0 = 不避重）
          </label>
          <label className="flex items-center gap-2 text-slate-500">
            随机种子
            <input
              className="input w-28 py-1 text-xs"
              placeholder="留空随机"
              value={seed}
              disabled={busy}
              onChange={(e) => setSeed(e.target.value)}
              inputMode="numeric"
            />
          </label>
        </div>

        {preview !== null && (
          <div className="mt-3 rounded-md border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-700 dark:border-blue-800 dark:bg-blue-900/30 dark:text-blue-300">
            预览：共 {preview.total} 题 ·{' '}
            {Object.entries(preview.distribution)
              .map(([module, count]) => `${moduleLabel(module)} ${count}`)
              .join(' / ')}
          </div>
        )}
        {notice !== null && preview === null && (
          <p className="mt-3 rounded-md border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-700 dark:border-blue-800 dark:bg-blue-900/30 dark:text-blue-300">
            {notice}
          </p>
        )}
        {error !== null && (
          <p className="mt-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-600 dark:border-red-800 dark:bg-red-900/30 dark:text-red-300">
            {error}
          </p>
        )}

        <div className="mt-6 flex items-center justify-center gap-3">
          <button
            type="button"
            className="rounded-full border border-slate-200 px-6 py-2 text-sm text-slate-600 hover:border-slate-300 disabled:opacity-60 dark:border-slate-600 dark:text-slate-300"
            disabled={busy}
            onClick={onClose}
          >
            取消
          </button>
          <button
            type="button"
            className="rounded-full border border-[#4775FE] px-6 py-2 text-sm text-[#4775FE] hover:bg-blue-50 disabled:opacity-60"
            disabled={busy || totalQuestions === 0}
            onClick={() => void previewCompose()}
          >
            {busy ? '组卷中…' : '预览组卷'}
          </button>
          <button
            type="button"
            className="rounded-full bg-[#4775FE] px-7 py-2 text-sm font-medium text-white hover:bg-[#3563f0] disabled:opacity-60"
            disabled={busy || totalQuestions === 0}
            onClick={() => void generate()}
          >
            {busy ? '组卷中…' : '开始做题'}
          </button>
        </div>
        <p className="mt-3 text-center text-[11px] text-slate-400">
          {section === 'xingce'
            ? '从题库目录里的全部行测历年试卷 JSON 随机抽题，抽中后才写入数据库；专项题库不会因此增加。'
            : '近 N 年只抽该年份范围内的真题；题目不足时会在开卷前提示。'}
        </p>
      </div>
    </div>
  );
}
