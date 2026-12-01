/**
 * components/content/ContentPackPanel.tsx — 设置页「内容包」卡片（无 props 亦可使用）。
 *
 * 数据来源：content:status（内置包 + 最近导入）、content:progress（导入进度）。
 * 导入语义：幂等；只新增题目，不覆盖已有题目 / 作答 / 笔记 / 学习目标。
 */
import { useEffect, useRef, useState } from 'react';
import { Download, FolderOpen } from 'lucide-react';
import { invoke } from '@renderer/lib/ipc';
import { useContentProgress } from '@renderer/lib/useContentProgress';
import { ContentProgressBar } from '@renderer/components/content/ContentProgressBar';
import { KV_KEY_AUTO_IMPORT_BUNDLED } from '@shared/constants';
import type { ContentImportResult, ContentProgress, RecoveryStatus } from '@shared/types';

export interface ContentPackPanelProps {
  /** 实际导入了新题目时调用（供设置页刷新相关页面/统计）。 */
  onChanged?: (() => void) | undefined;
}

/** 把未知异常收窄成可展示的中文提示（不展示原始堆栈）。 */
function describeError(error: unknown): string {
  if (error instanceof Error) {
    const message = error.message.trim();
    if (message !== '') return message;
  } else if (typeof error === 'string' && error.trim() !== '') {
    return error.trim();
  }
  return '未知错误';
}

function formatTime(timestamp: number): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return String(timestamp);
  return date.toLocaleString('zh-CN', { hour12: false });
}

function describeImportResult(result: ContentImportResult): string {
  const base = `导入 ${result.imported} 题，跳过 ${result.skipped} 题（共 ${result.total} 题）。`;
  const failures = result.failures ?? [];
  if (failures.length === 0) return base;
  return `${base}仍有 ${failures.length} 道题失败：${failures.slice(0, 5).join('；')}${
    failures.length > 5 ? '…' : ''
  }`;
}

export function ContentPackPanel({ onChanged }: ContentPackPanelProps = {}): JSX.Element {
  const progress = useContentProgress();
  const progressAtStart = useRef<ContentProgress | null>(null);
  const [status, setStatus] = useState<RecoveryStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<'bundled' | 'pick' | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // 启动时自动导入内置题库：缺省关闭（专题题库与历年试卷分离，不自动把试卷题目灌进题库）
  const [autoImportBundled, setAutoImportBundled] = useState(false);
  const [autoImportLoaded, setAutoImportLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void invoke('settings:get', { key: KV_KEY_AUTO_IMPORT_BUNDLED })
      .then((res) => {
        if (!cancelled) {
          setAutoImportBundled(res.value === '1');
          setAutoImportLoaded(true);
        }
      })
      .catch(() => {
        // 读取失败保持关闭，不改写用户设置
        if (!cancelled) setAutoImportLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const toggleAutoImport = async (next: boolean): Promise<void> => {
    const previous = autoImportBundled;
    setAutoImportBundled(next);
    setError(null);
    try {
      await invoke('settings:set', {
        key: KV_KEY_AUTO_IMPORT_BUNDLED,
        value: next ? '1' : '0'
      });
      setNotice(
        next
          ? '已开启启动时自动导入内置题库（下次启动生效）。'
          : '已关闭启动时自动导入内置题库（下次启动生效）；仍可手动导入。'
      );
    } catch (err) {
      setAutoImportBundled(previous);
      setError(`保存自动导入设置失败：${describeError(err)}`);
    }
  };

  useEffect(() => {
    let cancelled = false;
    void invoke('content:status', {})
      .then((res) => {
        if (!cancelled) {
          setStatus(res.status);
          setError(null);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(`读取内容包状态失败：${describeError(err)}`);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const refreshStatus = async (): Promise<void> => {
    try {
      const res = await invoke('content:status', {});
      setStatus(res.status);
    } catch (err) {
      setError(`刷新内容包状态失败：${describeError(err)}`);
    }
  };

  const requestCancel = async (): Promise<void> => {
    if (busy === null) return;
    setCancelling(true);
    try {
      await invoke('content:cancel', {});
    } catch {
      setCancelling(false);
    }
  };

  const runImport = async (kind: 'bundled' | 'pick'): Promise<void> => {
    setError(null);
    setNotice(null);
    setCancelling(false);
    progressAtStart.current = progress;
    setBusy(kind);
    try {
      const res =
        kind === 'bundled'
          ? await invoke('content:ensureBundled', {})
          : await invoke('content:pickPack', {});
      const result: ContentImportResult | null = res.result;

      if (result === null) {
        setNotice(
          kind === 'bundled'
            ? '没有需要导入的内置内容包（可能已经是同版本）。'
            : '已取消导入（未选择内容包）。'
        );
      } else if (result.cancelled) {
        setNotice(`已取消导入：${describeImportResult(result)}已完成的批次会保留。`);
      } else {
        setNotice(`导入完成：${describeImportResult(result)}`);
        if (result.imported > 0) onChanged?.();
      }

      await refreshStatus();
    } catch (err) {
      setError(`导入内容包失败：${describeError(err)}`);
    } finally {
      setBusy(null);
      setCancelling(false);
    }
  };

  const bundled = status?.bundledPack ?? null;
  const lastPack = status?.lastPack ?? null;
  const sameVersion =
    bundled !== null &&
    lastPack !== null &&
    lastPack.packId === bundled.packId &&
    lastPack.version === bundled.version;
  const activeProgress = progress !== null && progress !== progressAtStart.current ? progress : null;

  return (
    <section className="card p-4">
      <h2 className="mb-1 text-sm font-semibold">内容包</h2>
      <p className="mb-3 text-xs text-slate-400">
        内置题库随安装包离线分发，也可从本地文件夹导入。
      </p>

      <label className="mb-3 flex cursor-pointer items-start gap-2 rounded-md border border-slate-200 bg-slate-50 p-2.5 text-xs dark:border-slate-700 dark:bg-slate-900/60">
        <input
          type="checkbox"
          className="mt-0.5 h-3.5 w-3.5 cursor-pointer accent-blue-600"
          checked={autoImportBundled}
          disabled={!autoImportLoaded || busy !== null}
          onChange={(e) => void toggleAutoImport(e.target.checked)}
        />
        <span className="min-w-0">
          <span className="font-medium text-slate-600 dark:text-slate-300">
            启动时自动导入内置题库
          </span>
          <span className="mt-0.5 block leading-relaxed text-slate-400">
            缺省关闭：启动不自动写库；需要时再手动「校验并导入内置题库」。当前：
            {autoImportBundled ? '已开启' : '已关闭'}
          </span>
        </span>
      </label>

      {loading ? (
        <p className="text-sm text-slate-500 dark:text-slate-400">正在读取内容包状态…</p>
      ) : status === null ? (
        error !== null && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>
      ) : (
        <div className="space-y-3 text-sm">
          <div className="rounded-md bg-slate-50 p-3 dark:bg-slate-900/60">
            <div className="text-xs font-semibold text-slate-500 dark:text-slate-400">
              内置内容包
            </div>
            {bundled !== null ? (
              <dl className="mt-1 space-y-0.5 text-xs text-slate-600 dark:text-slate-300">
                <div className="flex gap-1">
                  <dt className="shrink-0 text-slate-400">名称：</dt>
                  <dd className="break-words">{bundled.name}</dd>
                </div>
                <div className="flex gap-1">
                  <dt className="shrink-0 text-slate-400">packId：</dt>
                  <dd className="break-all">{bundled.packId}</dd>
                </div>
                <div className="flex flex-wrap gap-x-3">
                  <span>版本：{bundled.version}</span>
                  <span>题量：{bundled.questionCount}</span>
                  <span>
                    状态：
                    <span
                      className={
                        sameVersion
                          ? 'text-green-600 dark:text-green-400'
                          : 'text-amber-600 dark:text-amber-400'
                      }
                    >
                      {sameVersion ? '已导入同版本' : '待导入'}
                    </span>
                  </span>
                </div>
              </dl>
            ) : (
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                当前安装包未内置内容包。
              </p>
            )}
          </div>

          <div className="rounded-md border border-slate-200 p-3 text-xs dark:border-slate-700">
            <span className="text-slate-400">最近导入：</span>
            {lastPack !== null ? (
              <span className="text-slate-600 dark:text-slate-300">
                版本 {lastPack.version} · {formatTime(lastPack.importedAt)} · {lastPack.questionCount}{' '}
                题
              </span>
            ) : (
              <span className="text-slate-500 dark:text-slate-400">尚未导入</span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              className="btn-primary"
              disabled={busy !== null || bundled === null || sameVersion}
              title={
                bundled === null
                  ? '当前安装包未内置内容包'
                  : sameVersion
                    ? '已导入同版本内置题库'
                    : undefined
              }
              onClick={() => void runImport('bundled')}
            >
              <Download size={14} /> {sameVersion ? '内置题库已是最新' : '校验并导入内置题库'}
            </button>
            <button
              type="button"
              className="btn-outline"
              disabled={busy !== null}
              onClick={() => void runImport('pick')}
            >
              <FolderOpen size={14} /> 从文件夹导入内容包
            </button>
            {busy !== null && (
              <span className="text-xs text-slate-400">
                {busy === 'bundled' ? '正在校验并导入内置题库…' : '正在导入所选内容包…'}
              </span>
            )}
          </div>

          {busy !== null && (
            <div className="space-y-2">
              {activeProgress !== null ? (
                <ContentProgressBar
                  progress={activeProgress}
                  onCancel={() => void requestCancel()}
                  cancelling={cancelling}
                />
              ) : (
                <div className="rounded-lg border border-slate-200 bg-white p-3 dark:border-slate-700 dark:bg-slate-800">
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-slate-600 dark:text-slate-300">
                      正在准备导入…
                    </span>
                    <button
                      type="button"
                      className="btn-ghost ml-auto px-2 py-0.5 text-xs"
                      disabled={cancelling}
                      onClick={() => void requestCancel()}
                    >
                      {cancelling ? '取消中…' : '取消'}
                    </button>
                  </div>
                  <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-700">
                    <div className="h-full w-1/3 animate-pulse rounded-full bg-[#4775FE]" />
                  </div>
                </div>
              )}
            </div>
          )}

          {error !== null && (
            <p role="alert" className="break-words text-xs text-red-600 dark:text-red-400">
              {error}
            </p>
          )}
          {notice !== null && (
            <p role="status" className="break-words text-xs text-slate-600 dark:text-slate-300">
              {notice}
            </p>
          )}

          <p className="text-xs leading-relaxed text-slate-400">
            导入是幂等的：同一版本不会重复写库；只会新增题目，不覆盖已有题目、作答记录、笔记或学习目标。
            内容包只来自真实文件（内置资源或你选择的文件夹），不会联网生成题目。
          </p>
        </div>
      )}
    </section>
  );
}
