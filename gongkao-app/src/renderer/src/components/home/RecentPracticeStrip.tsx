/**
 * components/home/RecentPracticeStrip.tsx — 首页顶部最近 5 场练习。
 *
 * 用户要求：练习历史最多显示 5 场（一场算一条），旁边有「全部」进入完整历史；
 * 只显示真正开始作答的场次（hideEmpty），空白卷不占位置。
 */
import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ChevronRight, History } from 'lucide-react';
import type { PracticeSessionSummary } from '@shared/types';
import { invoke } from '@renderer/lib/ipc';
import { useReloadOnContentChange } from '@renderer/lib/contentRefresh';

function formatWhen(at: number): string {
  const date = new Date(at);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return `今天 ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  }
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

export function RecentPracticeStrip(): JSX.Element {
  const navigate = useNavigate();
  const [sessions, setSessions] = useState<PracticeSessionSummary[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async (): Promise<void> => {
    try {
      const res = await invoke('session:list', {
        page: 1,
        pageSize: 5,
        hideEmpty: true
      });
      setSessions(res.items);
    } catch {
      // 首页历史条失败不影响做题入口
      setSessions([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);
  useReloadOnContentChange(load);

  return (
    <section className="rounded-xl border border-slate-200 bg-white px-4 py-3 dark:border-slate-700 dark:bg-slate-800">
      <div className="flex items-center gap-2">
        <h2 className="flex items-center gap-1.5 text-sm font-semibold text-slate-700 dark:text-slate-200">
          <History size={15} /> 练习历史
        </h2>
        <span className="text-[11px] text-slate-400">最近 5 场</span>
        <Link
          to="/history"
          className="ml-auto flex items-center gap-0.5 text-xs text-[#4775FE] hover:underline dark:text-blue-300"
        >
          全部 <ChevronRight size={13} />
        </Link>
      </div>
      {loading ? (
        <p className="mt-2 text-xs text-slate-400">加载最近练习…</p>
      ) : sessions.length === 0 ? (
        <p className="mt-2 text-xs text-slate-400">还没有练习记录；从下方任一入口开始做题。</p>
      ) : (
        <div className="mt-2 grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
          {sessions.map((session) => {
            const done = session.finishedAt !== null;
            return (
              <button
                key={session.id}
                type="button"
                onClick={() => navigate(`/practice/${session.id}`)}
                className="min-w-0 rounded-lg border border-slate-200 px-2.5 py-2 text-left transition-colors hover:border-[#4775FE] hover:bg-blue-50/40 dark:border-slate-700 dark:hover:border-blue-500 dark:hover:bg-blue-900/20"
                title={session.title}
              >
                <div className="truncate text-xs font-medium text-slate-700 dark:text-slate-200">
                  {session.title}
                </div>
                <div className="mt-1 flex items-center justify-between text-[11px] text-slate-400">
                  <span>{formatWhen(session.startedAt)}</span>
                  <span className={done ? 'text-slate-400' : 'text-amber-600 dark:text-amber-400'}>
                    {done ? '已完成' : '继续做题'}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}