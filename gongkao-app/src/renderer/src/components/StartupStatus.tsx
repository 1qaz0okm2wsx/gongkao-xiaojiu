/**
 * components/StartupStatus.tsx — 启动后台任务的小提示卡。
 *
 * 数据库健康检查、个人数据 JSON → SQLite 缓存重建都在主进程后台执行；
 * 首页必须先可用，不能用整页 loading 挡住导航和按钮。这个卡片固定在右上角，
 * 不拦截鼠标事件，完成/失败后自动收起或显示可关闭的错误。
 */
import { AlertTriangle, Loader2, X } from 'lucide-react';

export function StartupStatus({
  state,
  detail,
  onDismiss
}: {
  state: 'preparing' | 'ready' | 'failed';
  detail?: string | undefined;
  onDismiss: () => void;
}): JSX.Element | null {
  if (state === 'ready') return null;

  if (state === 'preparing') {
    return (
      <div
        className="pointer-events-none fixed right-4 top-4 z-[114] w-[19rem] max-w-[calc(100vw-2rem)] rounded-lg border border-slate-200 bg-white/95 p-3 shadow-lg dark:border-slate-700 dark:bg-slate-800/95"
        role="status"
        aria-live="polite"
      >
        <div className="flex items-start gap-2">
          <Loader2 size={18} className="mt-0.5 shrink-0 animate-spin text-[#4775FE]" />
          <div className="min-w-0">
            <p className="text-sm font-medium text-slate-800 dark:text-slate-100">
              正在后台准备本地缓存
            </p>
            <p className="mt-0.5 text-xs leading-5 text-slate-500 dark:text-slate-400">
              可以先浏览首页、点按钮和导航；完成后会自动刷新，不会整页遮挡。
            </p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className="fixed right-4 top-4 z-[114] w-[22rem] max-w-[calc(100vw-2rem)] rounded-lg border border-amber-200 bg-white p-3 shadow-xl dark:border-amber-800 dark:bg-slate-800"
      role="alert"
    >
      <div className="flex items-start gap-2">
        <AlertTriangle size={18} className="mt-0.5 shrink-0 text-amber-500" />
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-2">
            <p className="text-sm font-medium text-slate-800 dark:text-slate-100">
              个人数据缓存未完全就绪
            </p>
            <button
              type="button"
              className="btn-ghost -mr-1 -mt-0.5 rounded p-0.5"
              aria-label="关闭提示"
              onClick={onDismiss}
            >
              <X size={14} />
            </button>
          </div>
          <p className="mt-1 break-words text-xs leading-5 text-amber-700 dark:text-amber-300">
            {detail ?? '应用仍可使用，但部分历史/统计可能暂时为空。'}
          </p>
        </div>
      </div>
    </div>
  );
}