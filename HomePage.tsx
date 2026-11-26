/**
 * routes/HomePage.tsx — 首页：总览统计 + 快捷入口 + 最近练习。
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { invoke } from '@renderer/lib/ipc';
import type { OverviewStats, PracticeSessionSummary } from '@shared/types';
import { EXAM_MODULE_LABELS, SESSION_MODE_LABELS } from '@shared/types';

function formatDuration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m > 0 ? `${m} 分 ${s} 秒` : `${s} 秒`;
}

function formatDate(ts: number): string {
  return new Date(ts).toLocaleString('zh-CN', { hour12: false });
}

export function HomePage(): JSX.Element {
  const [stats, setStats] = useState<OverviewStats | null>(null);
  const [recent, setRecent] = useState<PracticeSessionSummary[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const loadAll = async (): Promise<void> => {
      setLoading(true);
      try {
        const [overview, sessions] = await Promise.all([
          invoke('analytics:overview', {}),
          invoke('session:list', { page: 1, pageSize: 8 })
        ]);
        setStats(overview.stats);
        setRecent(sessions.items);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setLoading(false);
      }
    };
    void loadAll();
  }, []);

  return (
    <div className="mx-auto max-w-5xl space-y-6 p-6">
      <header>
        <h1 className="text-2xl font-bold">开始今天的刷题</h1>
        <p className="mt-1 text-sm text-slate-500">
          本地离线优先的公考 / 行测 / 申论刷题工作台：题库自主可控、数据分析深度可定制。
        </p>
      </header>

      {error !== null && (
        <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-300">
          加载失败：{error}
        </div>
      )}

      <section className="grid grid-cols-2 gap-4 md:grid-cols-4">
        {[
          { label: '题库总数', value: loading && stats === null ? '—' : (stats?.totalQuestions ?? 0) },
          { label: '练习次数', value: loading && stats === null ? '—' : (stats?.totalSessions ?? 0) },
          { label: '累计作答', value: loading && stats === null ? '—' : (stats?.totalAnswers ?? 0) },
          {
            label: '总正确率',
            value: loading && stats === null ? '—' : `${Math.round((stats?.overallAccuracy ?? 0) * 100)}%`
          }
        ].map((item) => (
          <div key={item.label} className="card p-4">
            <div className="text-xs text-slate-500">{item.label}</div>
            <div className="mt-1 text-2xl font-semibold text-blue-700 dark:text-blue-400">
              {item.value}
            </div>
          </div>
        ))}
      </section>

      <section className="flex flex-wrap gap-3">
        <Link to="/compose" className="btn-primary">
          开始组卷练习
        </Link>
        <Link to="/questions" className="btn-outline">
          导入 / 管理题库
        </Link>
        <Link to="/drills" className="btn-outline">
          生成专题练习
        </Link>
        <Link to="/analysis" className="btn-outline">
          查看薄弱诊断
        </Link>
      </section>

      <section className="card">
        <h2 className="border-b border-slate-200 px-4 py-3 text-sm font-semibold dark:border-slate-700">
          最近练习
        </h2>
        {!loading && recent.length === 0 ? (
          <p className="px-4 py-6 text-sm text-slate-500">
            还没有练习记录。先到「题库」导入题目，再「组卷练习」开始刷题。
          </p>
        ) : (
          <ul className="divide-y divide-slate-100 dark:divide-slate-700">
            {recent.map((s) => (
              <li key={s.id} className="flex items-center justify-between px-4 py-3 text-sm">
                <div className="min-w-0">
                  <div className="truncate font-medium">{s.title}</div>
                  <div className="text-xs text-slate-500">
                    {SESSION_MODE_LABELS[s.mode]} · {formatDate(s.startedAt)} · 用时{' '}
                    {formatDuration(s.totalTimeSeconds)}
                  </div>
                </div>
                <div className="shrink-0 text-right">
                  {s.finishedAt !== null ? (
                    <span
                      className={`font-semibold ${
                        s.answeredCount > 0 && s.correctCount / s.answeredCount >= 0.6
                          ? 'text-green-600 dark:text-green-400'
                          : 'text-red-600 dark:text-red-400'
                      }`}
                    >
                      {s.correctCount}/{s.answeredCount}
                    </span>
                  ) : (
                    <Link to={`/practice/${s.id}`} className="btn-primary px-2 py-1 text-xs">
                      继续练习
                    </Link>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="text-xs text-slate-400">
        行测模块：{Object.entries(EXAM_MODULE_LABELS).slice(0, 6).map(([, v]) => v).join(' / ')}
        ；申论模块：{Object.entries(EXAM_MODULE_LABELS).slice(6).map(([, v]) => v).join(' / ')}
      </section>
    </div>
  );
}
