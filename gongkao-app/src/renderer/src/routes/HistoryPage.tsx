/**
 * routes/HistoryPage.tsx — 练习历史（对标粉笔「练习历史 → 全部」）。
 *
 * 分页列出全部练习场次：名称 / 类型（试卷·专题·练习）/ 开始时间 / 用时 / 得分 / 状态。
 * 未交卷的场次可「继续做题」，已交卷的场次可「查看报告」（复盘模式）。
 */
import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { invoke } from '@renderer/lib/ipc';
import type { PracticeSessionSummary } from '@shared/types';

const PAGE_SIZE = 20;

function modeTag(mode: PracticeSessionSummary['mode']): string {
  if (mode === 'paper') return '试卷';
  if (mode === 'special_drill') return '专题';
  return '练习';
}

function formatWhen(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}.${pad(d.getMonth() + 1)}.${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatDuration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m > 0 ? `${m} 分 ${s} 秒` : `${s} 秒`;
}

export function HistoryPage(): JSX.Element {
  const navigate = useNavigate();
  const [items, setItems] = useState<PracticeSessionSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (p: number): Promise<void> => {
    setLoading(true);
    try {
      const res = await invoke('session:list', { page: p, pageSize: PAGE_SIZE });
      setItems(res.items);
      setTotal(res.total);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(page);
  }, [load, page]);

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className="mx-auto max-w-5xl space-y-4 p-6">
      <header>
        <h1 className="text-2xl font-bold">练习历史</h1>
        <p className="mt-1 text-sm text-slate-500">共 {total} 场练习，按开始时间倒序。</p>
      </header>

      {error !== null && (
        <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-300">
          加载失败：{error}
        </div>
      )}

      {loading && items.length === 0 ? (
        <p className="py-10 text-center text-sm text-slate-500">加载中…</p>
      ) : items.length === 0 ? (
        <div className="card p-10 text-center text-sm text-slate-500">还没有练习记录。</div>
      ) : (
        <table className="card w-full text-left text-sm">
          <thead>
            <tr className="border-b border-slate-200 text-xs text-slate-500 dark:border-slate-700">
              <th className="px-4 py-2.5 font-medium">名称</th>
              <th className="px-4 py-2.5 font-medium">类型</th>
              <th className="px-4 py-2.5 font-medium">开始时间</th>
              <th className="px-4 py-2.5 text-right font-medium">用时</th>
              <th className="px-4 py-2.5 text-right font-medium">得分</th>
              <th className="px-4 py-2.5 text-right font-medium">状态</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-700/60">
            {items.map((s) => {
              const done = s.finishedAt !== null;
              const score =
                done && s.answeredCount > 0 ? Math.round((s.correctCount / s.answeredCount) * 100) : null;
              return (
                <tr key={s.id} className="transition-colors hover:bg-slate-50 dark:hover:bg-slate-700/40">
                  <td className="max-w-[22rem] truncate px-4 py-2.5 font-medium" title={s.title}>
                    {s.title}
                  </td>
                  <td className="px-4 py-2.5">
                    <span className="rounded bg-blue-50 px-1.5 py-0.5 text-[10px] text-[#4775FE] dark:bg-blue-900/40 dark:text-blue-300">
                      {modeTag(s.mode)}
                    </span>
                  </td>
                  <td className="px-4 py-2.5 text-xs text-slate-500">{formatWhen(s.startedAt)}</td>
                  <td className="px-4 py-2.5 text-right text-xs text-slate-500">
                    {done ? formatDuration(s.totalTimeSeconds) : '—'}
                  </td>
                  <td className="px-4 py-2.5 text-right font-semibold text-slate-700 dark:text-slate-200">
                    {score === null ? '—' : `${score}`}
                  </td>
                  <td className="px-4 py-2.5 text-right">
                    {done ? (
                      <span className="rounded-full bg-slate-100 px-2.5 py-1 text-xs text-slate-500 dark:bg-slate-700 dark:text-slate-300">
                        已完成
                      </span>
                    ) : (
                      <span className="rounded-full bg-red-50 px-2.5 py-1 text-xs text-red-500 dark:bg-red-900/30 dark:text-red-300">
                        继续做题
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-right">
                    <button
                      type="button"
                      className="btn-ghost px-2 py-1 text-xs"
                      onClick={() => navigate(`/practice/${s.id}`)}
                    >
                      {done ? '查看报告' : '继续'}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      {totalPages > 1 && (
        <div className="flex items-center justify-center gap-2">
          <button
            type="button"
            className="btn-ghost px-2 py-1"
            disabled={page <= 1}
            onClick={() => setPage((v) => Math.max(1, v - 1))}
          >
            <ChevronLeft size={14} />
          </button>
          <span className="text-xs text-slate-500">
            {page} / {totalPages}
          </span>
          <button
            type="button"
            className="btn-ghost px-2 py-1"
            disabled={page >= totalPages}
            onClick={() => setPage((v) => Math.min(totalPages, v + 1))}
          >
            <ChevronRight size={14} />
          </button>
        </div>
      )}
    </div>
  );
}
