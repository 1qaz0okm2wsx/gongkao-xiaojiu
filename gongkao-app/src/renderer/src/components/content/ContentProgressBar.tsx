/**
 * components/content/ContentProgressBar.tsx — 内容包校验/下载/导入的进度条（恢复页与设置页共用）。
 * 结构：阶段中文说明 + 百分比 + 细进度条 + 可取消。
 */
import type { ContentProgress } from '@shared/types';

const STAGE_LABELS: Readonly<Record<ContentProgress['stage'], string>> = {
  verify: '校验内容包',
  download: '下载内容包',
  import: '导入题库',
  cancelled: '已取消',
  done: '完成',
  error: '失败'
};

export function ContentProgressBar({
  progress,
  onCancel,
  cancelling = false
}: {
  progress: ContentProgress;
  onCancel?: (() => void) | undefined;
  cancelling?: boolean;
}): JSX.Element {
  const percent = Math.max(0, Math.min(100, Math.round(progress.percent)));
  const failed = progress.stage === 'error';
  return (
    <div className="rounded-lg border border-slate-200 bg-white p-3 text-sm dark:border-slate-700 dark:bg-slate-800">
      <div className="mb-1.5 flex items-center gap-2">
        <span className={`text-xs font-medium ${failed ? 'text-red-600 dark:text-red-400' : 'text-slate-600 dark:text-slate-300'}`}>
          {STAGE_LABELS[progress.stage]}
        </span>
        <span className="text-xs text-slate-400">{percent}%</span>
        {typeof progress.current === 'number' && typeof progress.total === 'number' && (
          <span className="text-xs text-slate-400">
            （{progress.current}/{progress.total}）
          </span>
        )}
        {onCancel !== undefined &&
          !failed &&
          progress.stage !== 'done' &&
          progress.stage !== 'cancelled' && (
          <button
            type="button"
            className="btn-ghost ml-auto px-2 py-0.5 text-xs"
            disabled={cancelling}
            onClick={onCancel}
          >
            {cancelling ? '取消中…' : '取消'}
          </button>
        )}
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-700">
        <div
          className={`h-full rounded-full transition-all ${
            failed ? 'bg-red-500' : 'bg-[#4775FE]'
          }`}
          style={{ width: `${percent}%` }}
        />
      </div>
      <p className={`mt-1.5 text-xs ${failed ? 'text-red-600 dark:text-red-400' : 'text-slate-500 dark:text-slate-400'}`}>
        {progress.message}
      </p>
      {(progress.questionsPerSecond !== undefined || progress.elapsedMs !== undefined) && (
        <p className="mt-1 flex flex-wrap gap-x-3 text-xs text-slate-500 dark:text-slate-400">
          {progress.questionsPerSecond !== undefined && (
            <span>实测速度 {progress.questionsPerSecond.toFixed(1)} 题/秒</span>
          )}
          {progress.elapsedMs !== undefined && (
            <span>已用 {Math.floor(progress.elapsedMs / 1000)} 秒</span>
          )}
        </p>
      )}
    </div>
  );
}
