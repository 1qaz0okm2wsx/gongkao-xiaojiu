/**
 * components/UserDataConflictBanner.tsx — S-6 恢复冲突横幅。
 *
 * 恢复备份 / 内容包隔离重建 / 启动时发现数据库版本与 user-data 清单不一致后，
 * 主进程停止一切自动导出（防止旧 SQLite 缓存覆盖桌面 user-data 真源）。
 * 用户必须在这里显式二选一后，冲突状态才会解除：
 * - 用桌面 JSON 覆盖当前库（推荐：user-data 是个人数据真源）；
 * - 用当前库覆盖桌面 JSON（危险操作：需二次确认；数据库记录更少时要明确确认会丢哪些记录）。
 */
import { useCallback, useEffect, useState } from 'react';
import type { UserDataConflictStatus } from '@shared/types';
import { invoke, onEvent } from '@renderer/lib/ipc';
import { confirmDialog } from '@renderer/components/common/confirm';

const REASON_LABELS: Record<string, string> = {
  'db-restore': '已从备份恢复数据库',
  'recovery-restore': '已从本地备份恢复数据库',
  'content-rebuild': '数据库损坏后用内容包隔离重建',
  'revision-mismatch': '数据库与桌面 user-data 版本不一致'
};

const COUNT_LABELS: ReadonlyArray<{ key: 'sessions' | 'answers' | 'notes' | 'flags'; label: string }> = [
  { key: 'sessions', label: '场练习' },
  { key: 'answers', label: '条作答' },
  { key: 'notes', label: '条笔记' },
  { key: 'flags', label: '个收藏/存疑标记' }
];

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function UserDataConflictBanner(): JSX.Element | null {
  const [status, setStatus] = useState<UserDataConflictStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const next = await invoke('userdata:conflictStatus', {});
      setStatus(next.conflict !== null ? next : null);
    } catch (err) {
      console.warn('[user-data] 查询冲突状态失败:', err);
    }
  }, []);

  useEffect(() => {
    void refresh();
    // 启动后台初始化完成（可能新写入冲突标记）或恢复后页面重载时再次查询
    const off = onEvent('app:dataReady', () => {
      void refresh();
    });
    return off;
  }, [refresh]);

  if (status === null || status.conflict == null) return null;
  const conflict = status.conflict;

  const resolve = async (choice: 'json' | 'db'): Promise<void> => {
    if (choice === 'db') {
      const manifestMore = COUNT_LABELS.filter(
        (item) => (status.manifestCounts[item.key] ?? 0) > status.dbCounts[item.key]
      ).map(
        (item) =>
          `${item.label}：桌面 JSON ${status.manifestCounts[item.key] ?? 0}，当前库 ${status.dbCounts[item.key]}`
      );
      const message =
        manifestMore.length > 0
          ? `桌面 JSON 目前比当前数据库多出记录（${manifestMore.join('；')}）。继续会用当前数据库覆盖桌面 JSON，多出的记录将从真源中丢失。`
          : '继续会用当前数据库的个人数据覆盖桌面 JSON（user-data），覆盖前的版本会保留为备份目录。';
      const confirmed = await confirmDialog({
        title: '用当前库覆盖桌面 JSON？',
        message,
        confirmText: '确认覆盖',
        cancelText: '取消',
        danger: true,
        autoCloseSeconds: 0
      });
      if (!confirmed) return;
    }
    setBusy(true);
    setError(null);
    try {
      if (choice === 'json') {
        await invoke('userdata:resolveConflict', { choice: 'json' });
      } else {
        await invoke('userdata:resolveConflict', { choice: 'db', confirmOverwriteUserData: true });
      }
      // 个人数据与数据库已对齐：重载渲染层拿到最新状态
      window.location.reload();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  const manifestCounts = status.manifestCounts ?? {};
  const dbCounts = status.dbCounts ?? { sessions: 0, answers: 0, notes: 0, flags: 0 };

  return (
    <div
      role="alert"
      data-testid="user-data-conflict-banner"
      className="fixed inset-x-4 top-4 z-[110] mx-auto max-w-3xl rounded-lg border border-amber-300 bg-white p-4 shadow-xl dark:border-amber-700 dark:bg-slate-900"
    >
      <div className="font-semibold text-amber-800 dark:text-amber-200">
        检测到恢复/重建后的数据冲突，已停止自动导出
      </div>
      <p className="mt-1 break-words text-sm text-slate-600 dark:text-slate-300">
        {REASON_LABELS[conflict.reason] ?? conflict.reason}
        {conflict.detail !== undefined ? `：${conflict.detail}` : ''}
      </p>
      <p className="mt-1 break-words text-sm text-slate-600 dark:text-slate-300">
        桌面 JSON（user-data）：{manifestCounts['sessions'] ?? 0} 场练习 /{' '}
        {manifestCounts['answers'] ?? 0} 条作答 / {manifestCounts['notes'] ?? 0} 条笔记；当前数据库：
        {dbCounts.sessions} 场练习 / {dbCounts.answers} 条作答 / {dbCounts.notes} 条笔记。
      </p>
      {error !== null && (
        <p className="mt-2 break-words rounded-md border border-red-200 bg-red-50 p-2 text-xs text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
          操作失败：{error}
        </p>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          className="btn-primary"
          disabled={busy}
          onClick={() => void resolve('json')}
        >
          用桌面 JSON 覆盖当前库（推荐）
        </button>
        <button
          type="button"
          className="btn-outline"
          disabled={busy}
          onClick={() => void resolve('db')}
        >
          用当前库覆盖桌面 JSON
        </button>
      </div>
      <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
        在你做出选择前不会写入任何个人数据文件；桌面 user-data 是个人数据的权威副本（恢复前的数据库安全副本会保留到冲突解除）。
      </p>
    </div>
  );
}
