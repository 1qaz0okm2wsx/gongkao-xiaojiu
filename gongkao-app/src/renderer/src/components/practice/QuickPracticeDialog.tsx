/**
 * components/practice/QuickPracticeDialog.tsx — 首页「快速练习」设置弹窗。
 *
 * 点击快速练习卡后选题量与一个模块，从全部行测历年试卷 JSON 随机抽题。
 * 快速练习固定使用历年试卷题库；专项练习使用专项题库，两者不混用。
 */
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Check } from 'lucide-react';
import { invoke } from '@renderer/lib/ipc';
import { useFocusTrap } from '@renderer/lib/focusTrap';
import { confirmDialog } from '@renderer/components/common/confirm';
import { EXAM_MODULE_LABELS } from '@shared/types';

const TOTAL_OPTIONS = [5, 10, 15, 20, 30, 50, 100] as const;
/** 与粉笔首页一致的模块顺序：政治理论 → 常识 → 言语 → 数量 → 判断 → 资料 */
const MODULE_ORDER = [
  'political_theory',
  'common_knowledge',
  'verbal',
  'quantitative',
  'judgment',
  'data_analysis'
] as const;

export function QuickPracticeDialog({
  open,
  onClose
}: {
  open: boolean;
  onClose: () => void;
}): JSX.Element | null {
  const navigate = useNavigate();
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(open, dialogRef);
  const [total, setTotal] = useState(15);
  // 快速练习一次只练一个模块（与粉笔「选择模块 → 直接开练」一致）
  const [module, setModule] = useState<string>('judgment');
  // 快速练习固定使用历年试卷题库；专项题库属于「专项练习」，两者不混用。
  const [sourcePapers, setSourcePapers] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const startingRef = useRef(false);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setNotice(null);
    let cancelled = false;
    setSourcePapers(null);
    void (async () => {
      try {
        const library = await invoke('source:stats', {}).catch(() => null);
        if (cancelled) return;
        setSourcePapers(library?.available === true ? Number(library.totalPapers) : 0);
      } catch {
        if (!cancelled) setSourcePapers(0);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open]);

  if (!open) return null;

  const generate = async (): Promise<void> => {
    if (startingRef.current) return;
    if (module === '') {
      setError('请选择一个模块');
      return;
    }
    startingRef.current = true;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const moduleCounts: Record<string, number> = { [module]: total };
      setNotice('正在从全部行测历年试卷 JSON 中随机抽取题目…');
      const res = await invoke('paper:composeAndStart', {
        mode: 'module_balance',
        moduleCounts,
        excludeRecentDays: 30,
        poolScope: 'paper'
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
        aria-label="快速练习设置"
        className="w-full max-w-lg rounded-xl bg-white p-6 shadow-xl dark:bg-slate-800"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="text-base font-semibold text-slate-800 dark:text-slate-100">快速练习</h2>
        <p className="mt-1 text-xs text-slate-400">
          自选题量与一个模块；题库固定为历年试卷，不会与专项题库混用。
        </p>

        <div className="mt-5">
          <div className="mb-2 text-xs text-slate-500 dark:text-slate-400">题量</div>
          <div className="flex flex-wrap gap-2">
            {TOTAL_OPTIONS.map((value) => (
              <button
                key={value}
                type="button"
                disabled={busy}
                aria-pressed={total === value}
                onClick={() => setTotal(value)}
                className={`rounded-full border px-3 py-1 text-xs transition-colors ${
                  total === value
                    ? 'border-[#4775FE] bg-blue-50 font-medium text-[#4775FE] dark:bg-blue-900/30 dark:text-blue-300'
                    : 'border-slate-200 text-slate-500 dark:border-slate-600 dark:text-slate-300'
                }`}
              >
                {value} 题
              </button>
            ))}
          </div>
        </div>

        <div className="mt-4">
          <div className="mb-2 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>模块（单选）</span>
            <span className="text-[11px] text-slate-400">
              本次只练一个模块，可在做题页随时切换
            </span>
          </div>
          <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="练习模块">
            {MODULE_ORDER.map((value) => {
              const active = module === value;
              return (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={busy}
                  onClick={() => setModule(value)}
                  className={`rounded-full border px-3 py-1 text-xs transition-colors ${
                    active
                      ? 'border-[#4775FE] bg-blue-50 font-medium text-[#4775FE] dark:bg-blue-900/30 dark:text-blue-300'
                      : 'border-slate-200 text-slate-500 dark:border-slate-600 dark:text-slate-300'
                  }`}
                >
                  {EXAM_MODULE_LABELS[value]}
                </button>
              );
            })}
          </div>
        </div>

        <div className="mt-4">
          <div className="mb-2 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>题库</span>
            <span className="text-[11px] text-slate-400">快速练习固定使用历年试卷</span>
          </div>
          <div className="rounded-md border border-slate-200 px-3 py-2 text-sm text-slate-600 dark:border-slate-600 dark:text-slate-300">
            历年试卷
            <span className="ml-2 text-[11px] text-slate-400">
              {sourcePapers === null ? '统计中…' : `${sourcePapers} 套源卷 JSON`}
            </span>
            <span className="ml-2 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500 dark:bg-slate-700 dark:text-slate-300">
              不含专项题库
            </span>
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

        <div className="mt-6 flex items-center justify-center gap-3">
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
            {busy ? '组卷中…' : '开始练习'}
          </button>
        </div>
        <p className="mt-3 flex items-center justify-center gap-1 text-[11px] text-slate-400">
          <Check size={12} /> 从全部 {sourcePapers ?? 0} 套历年试卷中随机抽题
        </p>
      </div>
    </div>
  );
}