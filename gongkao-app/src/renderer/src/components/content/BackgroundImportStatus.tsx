/**
 * components/content/BackgroundImportStatus.tsx — 内置题库后台导入的右上角小进度卡。
 *
 * 首次启动/内容包升级不再整页挡住应用：用户可以先浏览界面，右下角/右上角显示进度；
 * 完成时 App 会调用 app:beep 响铃，并让当前页面重新加载数据。
 */
import { useEffect } from 'react';
import { AlertTriangle, CheckCircle2, Loader2, X, Bell } from 'lucide-react';
import type { ContentProgress, RecoveryStatus } from '@shared/types';

export type BackgroundImportPhase = 'idle' | 'running' | 'done' | 'cancelled' | 'error';

export interface BackgroundImportState {
  phase: BackgroundImportPhase;
  status: RecoveryStatus | null;
  message?: string | undefined;
  total?: number | undefined;
}

export function BackgroundImportStatus({
  state,
  progress,
  onRetry,
  onDismiss
}: {
  state: BackgroundImportState;
  progress: ContentProgress | null;
  onRetry: () => void;
  onDismiss: () => void;
}): JSX.Element | null {
  useEffect(() => {
    if (state.phase !== 'done') return;
    const timer = window.setTimeout(onDismiss, 8000);
    return () => window.clearTimeout(timer);
  }, [state.phase, onDismiss]);

  if (state.phase === 'idle') return null;

  const pack = state.status?.bundledPack ?? null;
  const running = state.phase === 'running';
  const done = state.phase === 'done';
  const cancelled = state.phase === 'cancelled';
  const failed = state.phase === 'error';
  const percent = done ? 100 : Math.max(0, Math.min(100, Math.round(progress?.percent ?? 0)));
  const total =
    state.total ?? progress?.total ?? (pack !== null ? pack.questionCount : undefined);
  const current = done ? total : progress?.current;
  const title = running
    ? '正在后台导入内置题库'
    : done
      ? '内置题库导入完成'
      : cancelled
        ? '内置题库导入已取消'
        : '内置题库导入未完成';

  return (
    <div
      className="fixed right-4 top-4 z-[115] w-[22rem] max-w-[calc(100vw-2rem)] rounded-lg border border-slate-200 bg-white p-3 shadow-xl dark:border-slate-700 dark:bg-slate-800"
      role="status"
      aria-live="polite"
    >
      <div className="flex items-start gap-2">
        <span className={`mt-0.5 shrink-0 ${failed ? 'text-red-500' : done ? 'text-emerald-500' : 'text-[#4775FE]'}`}>
          {running ? (
            <Loader2 size={18} className="animate-spin" />
          ) : done ? (
            <CheckCircle2 size={18} />
          ) : (
            <AlertTriangle size={18} />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-2">
            <p className="text-sm font-medium text-slate-800 dark:text-slate-100">{title}</p>
            {!running && (
              <button
                type="button"
                className="btn-ghost -mr-1 -mt-0.5 rounded p-0.5"
                aria-label="关闭导入提示"
                title="关闭"
                onClick={onDismiss}
              >
                <X size={14} />
              </button>
            )}
          </div>
          <p className="mt-0.5 truncate text-xs text-slate-500 dark:text-slate-400" title={pack?.name}>
            {pack !== null ? `${pack.name} · v${pack.version}` : '内置题库'}
          </p>

          {running && (
            <div className="mt-2">
              <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                <span>
                  {percent}%
                  {typeof current === 'number' && typeof total === 'number' ? `（${current}/${total}）` : ''}
                </span>
                <span className="truncate pl-2">{progress?.message ?? '准备导入…'}</span>
              </div>
              <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-700">
                <div className="h-full rounded-full bg-[#4775FE] transition-all" style={{ width: `${percent}%` }} />
              </div>
              <p className="mt-1 text-[11px] text-slate-400 dark:text-slate-500">
                可以继续浏览；完成后会自动刷新当前页并响铃提醒。
              </p>
            </div>
          )}

          {done && (
            <p className="mt-1.5 flex items-center gap-1 text-xs text-emerald-600 dark:text-emerald-400">
              <Bell size={12} /> 已导入 {total ?? pack?.questionCount ?? 0} 题，当前页已刷新
            </p>
          )}

          {cancelled && (
            <div className="mt-1.5">
              <p className="break-words text-xs text-amber-600 dark:text-amber-400">
                已按你的要求停止导入；已完成的题目会保留，可随时重试补齐。
              </p>
              <button type="button" className="btn-outline mt-2 px-2 py-1 text-xs" onClick={onRetry}>
                继续导入
              </button>
            </div>
          )}

          {failed && (
            <div className="mt-1.5">
              <p className="break-words text-xs text-red-600 dark:text-red-400">{state.message ?? '导入失败'}</p>
              <button type="button" className="btn-outline mt-2 px-2 py-1 text-xs" onClick={onRetry}>
                重试导入
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}