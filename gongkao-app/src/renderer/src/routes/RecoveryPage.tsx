/**
 * routes/RecoveryPage.tsx — 数据库无法打开时的全屏恢复页。
 *
 * 由 App 启动门禁在 content:status.healthy === false 时渲染（无侧边栏、无路由）。
 * 恢复途径：
 * - 内置内容包 / GitHub 私有仓库：只恢复题库（作答记录/笔记/学习目标不会恢复）
 * - 本地备份：恢复整个数据库（含用户数据）
 * - 打开数据文件夹：供用户自行备份或排查
 */
import { useRef, useState } from 'react';
import {
  AlertTriangle,
  Database,
  Download,
  FolderOpen,
  Github,
  HardDriveDownload,
  RefreshCw
} from 'lucide-react';
import { invoke } from '@renderer/lib/ipc';
import { useContentProgress } from '@renderer/lib/useContentProgress';
import { ContentProgressBar } from '@renderer/components/content/ContentProgressBar';
import { ContentPackPanel } from '@renderer/components/content/ContentPackPanel';
import { ContentRepoPanel } from '@renderer/components/content/ContentRepoPanel';
import type { ContentImportResult, ContentProgress, RecoveryStatus } from '@shared/types';

type BusyAction = 'bundle' | 'backup' | 'repo' | 'open';

interface RecoveryPageProps {
  status: RecoveryStatus;
  onRetry: () => void;
}

/** 把未知异常收窄成可展示的中文提示（只取 message，不展示原始堆栈）。 */
function describeError(error: unknown): string {
  if (error instanceof Error) {
    const message = error.message.trim();
    if (message !== '') return message;
  } else if (typeof error === 'string' && error.trim() !== '') {
    return error.trim();
  }
  return '未知错误';
}

function describeImportResult(result: ContentImportResult): string {
  const failures = result.failures ?? [];
  const base = `导入 ${result.imported} 题，跳过 ${result.skipped} 题（共 ${result.total} 题）。`;
  if (failures.length === 0) return base;
  return `${base}仍有 ${failures.length} 道题失败：${failures.slice(0, 5).join('；')}${
    failures.length > 5 ? '…' : ''
  }`;
}

export function RecoveryPage({ status, onRetry }: RecoveryPageProps): JSX.Element {
  const progress = useContentProgress();
  const progressAtStart = useRef<ContentProgress | null>(null);
  const [action, setAction] = useState<BusyAction | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const busy = action !== null;
  const contentBusy = action === 'bundle' || action === 'repo';
  // 上一次操作残留的 done/error 进度不算本次进度；等新事件到达后再显示进度条。
  const activeProgress = progress !== null && progress !== progressAtStart.current ? progress : null;
  const bundledPack = status.bundledPack;

  const cancel = async (): Promise<void> => {
    if (!contentBusy) return;
    setCancelling(true);
    try {
      await invoke('content:cancel', {});
    } catch {
      setCancelling(false);
    }
  };

  /** F19-27：替代阻塞式弹窗 —— 把结果写入行内 notice，短暂停留后重新加载 */
  const reloadWithNotice = (text: string): void => {
    setNotice(text);
    window.setTimeout(() => window.location.reload(), 900);
  };

  const runContentRestore = async (
    kind: 'bundle' | 'repo',
    restore: () => Promise<{ result: ContentImportResult }>
  ): Promise<void> => {
    setError(null);
    setNotice(null);
    setCancelling(false);
    progressAtStart.current = progress;
    setAction(kind);
    try {
      const { result } = await restore();
      if (result.cancelled) {
        setNotice(`已取消恢复：${describeImportResult(result)}已完成的批次会保留，可稍后重试。`);
        return;
      }
      reloadWithNotice(
        '题库恢复完成。\n\n注意：内容包只包含题目；若本次是从损坏数据库重建，用户作答记录、笔记与学习目标未恢复。应用即将重新加载…'
      );
    } catch (err) {
      setError(`恢复失败：${describeError(err)}`);
    } finally {
      setAction(null);
      setCancelling(false);
    }
  };

  const restoreFromBundle = (): Promise<void> =>
    runContentRestore('bundle', () => invoke('content:restoreFromBundle', {}));

  const restoreFromRepo = (): Promise<void> =>
    runContentRestore('repo', () => invoke('content:repoImport', {}));

  const restoreFromBackup = async (): Promise<void> => {
    setError(null);
    setNotice(null);
    setAction('backup');
    try {
      const res = await invoke('recovery:restoreBackup', {});
      // restored=false 表示用户在文件选择对话框中取消：按约定不提示。
      if (!res.restored) return;
      reloadWithNotice('备份恢复完成，应用将重新加载…');
    } catch (err) {
      setError(`从本地备份恢复失败：${describeError(err)}`);
    } finally {
      setAction(null);
    }
  };

  const openDataDir = async (): Promise<void> => {
    setError(null);
    setNotice(null);
    setAction('open');
    try {
      await invoke('app:openDataDir', {});
      setNotice('已在系统文件管理器中打开数据文件夹。');
    } catch (err) {
      setError(`打开数据文件夹失败：${describeError(err)}`);
    } finally {
      setAction(null);
    }
  };

  const retry = (): void => {
    setError(null);
    setNotice(null);
    onRetry();
  };

  // 内容包 / 仓库面板只在恢复页使用（2026-12-02 口径：设置页不出现，内容包只在数据库损坏恢复时使用）。
  // 面板导入成功后会重建数据库；与上方恢复按钮一致，提示后重新加载应用。
  const handlePanelRestored = (): void => {
    reloadWithNotice(
      '题库恢复完成。\n\n注意：内容包只包含题目；若本次是从损坏数据库重建，用户作答记录、笔记与学习目标未恢复。应用即将重新加载…'
    );
  };

  return (
    <div className="h-full overflow-auto bg-slate-100 dark:bg-slate-900">
      <div className="mx-auto flex min-h-full max-w-2xl flex-col justify-center p-6">
        <div className="card p-6">
          <header className="mb-5 flex items-center gap-3">
            <img
              src="./app-icon.svg"
              alt="公考小究"
              width={38}
              height={38}
              className="shrink-0 rounded-lg"
              draggable={false}
            />
            <div>
              <h1 className="text-xl font-bold">数据库恢复</h1>
              <p className="text-xs text-slate-400">
                数据库未能通过启动检查，请选择一种方式恢复题库或数据
              </p>
            </div>
          </header>

          <div className="mb-4 rounded-lg border border-red-200 bg-red-50 p-3 text-sm dark:border-red-900 dark:bg-red-950/40">
            <div className="flex items-start gap-2">
              <AlertTriangle size={16} className="mt-0.5 shrink-0 text-red-600 dark:text-red-400" />
              <div className="min-w-0">
                <p className="font-medium text-red-700 dark:text-red-300">错误原因</p>
                <p className="mt-1 break-words text-xs text-red-700/90 dark:text-red-300/90">
                  {status.error !== null && status.error.trim() !== ''
                    ? status.error
                    : '数据库未能通过启动健康检查。'}
                </p>
              </div>
            </div>
          </div>

          <div className="mb-3 rounded-md bg-slate-50 p-3 dark:bg-slate-900/60">
            <div className="flex items-center gap-1.5 text-xs text-slate-400">
              <Database size={13} /> 数据库位置
            </div>
            <p className="mt-1 break-all font-mono text-xs text-slate-600 dark:text-slate-300">
              {status.dbPath}
            </p>
          </div>

          <p className="mb-4 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
            旧数据库不会被删除，只会改名为{' '}
            <code className="rounded bg-slate-100 px-1 py-0.5 font-mono text-[11px] dark:bg-slate-700">
              gongkao.db.corrupt-&lt;时间戳&gt;
            </code>
            ，以便之后排查或留作备份。
          </p>

          <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs leading-relaxed text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
            <p className="font-medium">重要：内容包恢复只恢复题库</p>
            <p className="mt-1">
              作答记录、笔记、学习目标属于你的用户数据，内容包与私有仓库恢复都不会包含它们。
              若需要这些数据，请使用「从本地备份恢复」或你自己的备份。
            </p>
          </div>

          <div className="space-y-3">
            <div className="rounded-lg border border-slate-200 p-3 dark:border-slate-700">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <h2 className="text-sm font-medium">从内置内容包恢复</h2>
                  {bundledPack !== null ? (
                    <>
                      <p className="mt-1 break-words text-xs text-slate-500 dark:text-slate-400">
                        内置包：{bundledPack.name}
                      </p>
                      <p className="mt-0.5 break-all text-xs text-slate-400">
                        packId：{bundledPack.packId} · 版本：{bundledPack.version} · 题量：
                        {bundledPack.questionCount}
                      </p>
                    </>
                  ) : (
                    <p className="mt-1 text-xs text-red-600 dark:text-red-400">
                      当前安装包未内置内容包，请改用本地备份或 GitHub 私有仓库恢复。
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  className="btn-primary shrink-0"
                  disabled={busy || bundledPack === null}
                  onClick={() => void restoreFromBundle()}
                >
                  <Download size={14} /> 从内置内容包恢复
                </button>
              </div>
            </div>

            <div className="rounded-lg border border-slate-200 p-3 dark:border-slate-700">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <h2 className="text-sm font-medium">从本地备份恢复</h2>
                  <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                    恢复完整的数据库：题库、作答记录、笔记、学习目标。
                  </p>
                </div>
                <button
                  type="button"
                  className="btn-outline shrink-0"
                  disabled={busy}
                  onClick={() => void restoreFromBackup()}
                >
                  <HardDriveDownload size={14} /> 从本地备份恢复
                </button>
              </div>
            </div>

            {status.repoConfigured && (
              <div className="rounded-lg border border-slate-200 p-3 dark:border-slate-700">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h2 className="text-sm font-medium">从 GitHub 私有仓库恢复</h2>
                    <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                      下载并校验私有仓库中的内容包，只恢复题库。
                    </p>
                    <p className="mt-0.5 text-xs text-slate-400">只下载，不上传本地数据。</p>
                  </div>
                  <button
                    type="button"
                    className="btn-outline shrink-0"
                    disabled={busy}
                    onClick={() => void restoreFromRepo()}
                  >
                    <Github size={14} /> 从 GitHub 私有仓库恢复
                  </button>
                </div>
              </div>
            )}

            {/* 内容包面板 / GitHub 仓库配置面板只挂在恢复页（设置页按 2026-12-02 口径不再显示）：
                恢复页正是「内容包只在数据库损坏恢复时使用」的场景；ContentRepoPanel 提供仓库配置入口，
                否则 content-repo.json 无法通过界面创建。 */}
            <details className="rounded-lg border border-slate-200 p-3 text-sm dark:border-slate-700">
              <summary className="cursor-pointer text-sm font-medium text-slate-700 dark:text-slate-200">
                更多恢复方式：从本地文件夹导入内容包 / 配置 GitHub 私有仓库
              </summary>
              <div className="mt-3 space-y-3">
                <ContentPackPanel recovery onChanged={handlePanelRestored} />
                <ContentRepoPanel onChanged={handlePanelRestored} />
              </div>
            </details>
          </div>

          {contentBusy && (
            <div className="mt-4 space-y-2">
              {activeProgress !== null ? (
                <ContentProgressBar
                  progress={activeProgress}
                  onCancel={() => void cancel()}
                  cancelling={cancelling}
                />
              ) : (
                <div className="rounded-lg border border-slate-200 bg-white p-3 text-sm dark:border-slate-700 dark:bg-slate-800">
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-slate-600 dark:text-slate-300">
                      正在准备恢复…
                    </span>
                    <button
                      type="button"
                      className="btn-ghost ml-auto px-2 py-0.5 text-xs"
                      disabled={cancelling}
                      onClick={() => void cancel()}
                    >
                      {cancelling ? '取消中…' : '取消'}
                    </button>
                  </div>
                  <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-700">
                    <div className="h-full w-1/3 animate-pulse rounded-full bg-[#4775FE]" />
                  </div>
                </div>
              )}
              <p className="text-xs text-slate-400">恢复过程中可随时取消；已完成的批次会保留。</p>
            </div>
          )}

          {action === 'backup' && (
            <p className="mt-4 text-xs text-slate-500 dark:text-slate-400">
              正在从本地备份恢复，请稍候…
            </p>
          )}

          {error !== null && (
            <p
              role="alert"
              aria-live="polite"
              className="mt-4 break-words rounded-md border border-red-200 bg-red-50 p-2 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300"
            >
              {error}
            </p>
          )}
          {notice !== null && (
            <p
              role="status"
              aria-live="polite"
              className="mt-4 break-words rounded-md bg-slate-50 p-2 text-sm text-slate-600 dark:bg-slate-900/60 dark:text-slate-300"
            >
              {notice}
            </p>
          )}

          <div className="mt-5 flex flex-wrap items-center gap-3 border-t border-slate-200 pt-4 dark:border-slate-700">
            <button
              type="button"
              className="btn-ghost"
              disabled={busy}
              onClick={() => void openDataDir()}
            >
              <FolderOpen size={14} /> 打开数据文件夹
            </button>
            <button type="button" className="btn-outline" disabled={busy} onClick={retry}>
              <RefreshCw size={14} /> 重新检测
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
