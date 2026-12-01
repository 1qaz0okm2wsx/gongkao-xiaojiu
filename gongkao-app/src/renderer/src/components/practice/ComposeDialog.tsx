/**
 * components/practice/ComposeDialog.tsx — 粉笔式「设置出题年份」弹窗。
 *
 * 首页「智能组卷」卡 / 历年试卷「试卷分布图」都从这里进入：
 * 选择 不限 / 近5年 / 近10年 → 生成试卷 → 直接进入做题页。
 * 行测生成 15 题跨模块混合练习，申论每个模块各 1 题；全部来自本地题库。
 */
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Check } from 'lucide-react';
import { invoke } from '@renderer/lib/ipc';
import { confirmDialog } from '@renderer/components/common/confirm';
import { SHENLUN_MODULES } from '@shared/types';
import type { ComposePoolScope } from '@shared/types';

export type ComposeSection = 'xingce' | 'shenlun';
export type ComposeYearRange = 'all' | '5y' | '10y';

const CURRENT_YEAR = new Date().getFullYear();
const YEAR_OPTIONS: ReadonlyArray<[ComposeYearRange, string]> = [
  ['all', '不限'],
  ['5y', '近5年'],
  ['10y', '近10年']
];

/** 与粉笔口径一致：近 N 年 = 当前年份往前 N 个自然年（含当年） */
function yearFromOf(range: ComposeYearRange): number | undefined {
  if (range === 'all') return undefined;
  return CURRENT_YEAR - (range === '5y' ? 4 : 9);
}

const XINGCE_QUICK_COUNTS: Record<string, number> = {
  verbal: 3,
  quantitative: 3,
  judgment: 3,
  data_analysis: 3,
  common_knowledge: 2,
  political_theory: 1
};

const SHENLUN_COUNTS: Record<string, number> = Object.fromEntries(
  SHENLUN_MODULES.map((module) => [module, 1])
) as Record<string, number>;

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
  const [year, setYear] = useState<ComposeYearRange>(initialRange);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [poolScope, setPoolScope] = useState<ComposePoolScope>('auto');
  const [poolCounts, setPoolCounts] = useState<{ topic: number; paper: number } | null>(null);
  // busy 的 setState 是异步的：快速双击仍会创建两套会话，入口用同步 ref 拦截
  const startingRef = useRef(false);

  useEffect(() => {
    if (open) {
      setYear(initialRange);
      setError(null);
      setNotice(null);
    }
  }, [open, initialRange]);

  // 题源数量：专题有题才默认用专题；专题为空时自动从历年试卷抽题
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setPoolCounts(null);
    void (async () => {
      try {
        const [topic, paper] = await Promise.all([
          invoke('question:list', { page: 1, pageSize: 1, filters: { scope: 'topic' } }),
          invoke('question:list', { page: 1, pageSize: 1, filters: { scope: 'paper' } })
        ]);
        if (cancelled) return;
        const counts = { topic: Number(topic.total), paper: Number(paper.total) };
        setPoolCounts(counts);
        setPoolScope(counts.topic > 0 ? 'auto' : 'paper');
      } catch {
        // 数量读取失败时按后端 auto 逻辑
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open]);

  if (!open) return null;

  const generate = async (): Promise<void> => {
    if (startingRef.current) return;
    startingRef.current = true;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      let counts = poolCounts;
      if (counts === null) {
        const [topic, paper] = await Promise.all([
          invoke('question:list', { page: 1, pageSize: 1, filters: { scope: 'topic' } }),
          invoke('question:list', { page: 1, pageSize: 1, filters: { scope: 'paper' } })
        ]);
        counts = { topic: Number(topic.total), paper: Number(paper.total) };
        setPoolCounts(counts);
      }
      // 数据库刚清空时，智能组卷直接从历年试卷 JSON（行测/申论内容包）按需导入一次；
      // 导进来的题目都挂在 paper_questions 上，专题题库仍然保持 0。
      const needsPaperPool =
        poolScope === 'paper' || (poolScope === 'auto' && counts.topic === 0);
      if (needsPaperPool && counts.paper === 0) {
        setNotice('正在从历年试卷 JSON（行测 / 申论）读取题目…');
        await invoke('content:ensureBundled', {});
        const [topic, paper] = await Promise.all([
          invoke('question:list', { page: 1, pageSize: 1, filters: { scope: 'topic' } }),
          invoke('question:list', { page: 1, pageSize: 1, filters: { scope: 'paper' } })
        ]);
        counts = { topic: Number(topic.total), paper: Number(paper.total) };
        setPoolCounts(counts);
      }
      if (poolScope === 'paper' && counts.paper === 0) {
        setError('历年试卷暂无可用题目：请确认「历年试卷/题库」JSON 数据存在，或到设置 → 内容包导入内容包。');
        return;
      }
      if (poolScope === 'topic' && counts.topic === 0) {
        setError('专题题库暂无题目，请改选「历年试卷」或先导入专题题。');
        return;
      }
      setNotice(null);
      const moduleCounts = section === 'xingce' ? XINGCE_QUICK_COUNTS : SHENLUN_COUNTS;
      const res = await invoke('paper:composeAndStart', {
        mode: 'module_balance',
        moduleCounts,
        yearFrom: yearFromOf(year),
        excludeRecentDays: 30,
        poolScope
      });
      if (res.warnings.length > 0) {
        const proceed = await confirmDialog({
          title: '组卷提示',
          message: `${res.warnings.join('\n')}\n\n是否仍按当前结果开始练习？`,
          confirmText: '开始练习',
          cancelText: '返回调整'
        });
        if (!proceed) {
          // 未开练的空会话不能留在练习历史里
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
        role="dialog"
        aria-modal="true"
        aria-label="设置出题年份"
        className="w-full max-w-md rounded-xl bg-white p-6 shadow-xl dark:bg-slate-800"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="text-base font-semibold text-slate-800 dark:text-slate-100">设置出题年份</h2>
        <p className="mt-1 text-xs text-slate-400">
          {section === 'xingce' ? '行测 · 15 题跨模块混合练习' : '申论 · 5 个模块各 1 题'}
          ，全部从本地题库抽取
        </p>

        <div className="mt-5 grid grid-cols-3 gap-3">
          {YEAR_OPTIONS.map(([value, label]) => {
            const active = year === value;
            return (
              <button
                key={value}
                type="button"
                aria-pressed={active}
                disabled={busy}
                onClick={() => setYear(value)}
                className={`relative rounded-lg border-2 py-4 text-sm transition-colors ${
                  active
                    ? 'border-[#4775FE] bg-blue-50 font-medium text-[#4775FE] dark:bg-blue-900/30 dark:text-blue-300'
                    : 'border-slate-200 text-slate-600 hover:border-blue-300 dark:border-slate-600 dark:text-slate-300'
                }`}
              >
                {label}
                {active && (
                  <span className="absolute right-1.5 top-1.5 flex h-3.5 w-3.5 items-center justify-center rounded-sm bg-[#4775FE] text-white">
                    <Check size={10} strokeWidth={3.5} />
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <div className="mt-4 text-xs">
          <div className="mb-1.5 flex items-center justify-between text-slate-500 dark:text-slate-400">
            <span>题源</span>
            <span className="text-[11px] text-slate-400">
              {poolCounts === null
                ? '统计中…'
                : poolCounts.topic === 0
                  ? '专题题库为空，本次从历年试卷随机抽题'
                  : '专题有题时用专题，也可手动选历年试卷'}
            </span>
          </div>
          <div className="flex flex-wrap gap-2" role="group" aria-label="题源">
            {(
              [
                ['auto', '自动'],
                ['topic', `专题题库${poolCounts !== null ? ` ${poolCounts.topic}` : ''}`],
                ['paper', `历年试卷${poolCounts !== null ? ` ${poolCounts.paper}` : ''}`]
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                disabled={value === 'topic' && poolCounts !== null && poolCounts.topic === 0}
                className={`rounded-full border px-3 py-1 text-xs disabled:cursor-not-allowed disabled:opacity-50 ${
                  poolScope === value
                    ? 'border-[#4775FE] bg-blue-50 text-[#4775FE] dark:bg-blue-900/30 dark:text-blue-300'
                    : 'border-slate-200 text-slate-500 dark:border-slate-600 dark:text-slate-300'
                }`}
                onClick={() => setPoolScope(value)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {notice !== null && (
          <p className="mt-3 rounded-md border border-blue-200 bg-blue-50 px-2.5 py-2 text-xs text-blue-700 dark:border-blue-800 dark:bg-blue-900/30 dark:text-blue-300">
            {notice}
          </p>
        )}
        {error !== null && (
          <p className="mt-3 rounded-md border border-red-200 bg-red-50 px-2.5 py-2 text-xs text-red-600 dark:border-red-800 dark:bg-red-900/30 dark:text-red-300">
            {error}
          </p>
        )}

        <div className="mt-7 flex items-center justify-center gap-3">
          <button
            type="button"
            className="rounded-full border border-slate-200 px-8 py-2 text-sm text-slate-600 hover:border-slate-300 disabled:opacity-60 dark:border-slate-600 dark:text-slate-300"
            disabled={busy}
            onClick={onClose}
          >
            取消
          </button>
          <button
            type="button"
            className="rounded-full bg-[#4775FE] px-8 py-2 text-sm font-medium text-white hover:bg-[#3563f0] disabled:opacity-60"
            disabled={busy}
            onClick={() => void generate()}
          >
            {busy ? '组卷中…' : '生成试卷'}
          </button>
        </div>
        <p className="mt-4 text-center text-[11px] text-slate-400">
          近 N 年只抽该年份范围内的真题；题目不足时会在开卷前提示
        </p>
      </div>
    </div>
  );
}
