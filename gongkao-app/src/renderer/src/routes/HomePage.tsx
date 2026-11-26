/**
 * routes/HomePage.tsx — 题库工作台首页（对标粉笔题库首页的登录后版式）。
 *
 * 左栏：三张入口卡（快速练习 / 历年试卷 / 智能组卷）+「专项练习」知识点树（名称 | 已做/总题量 | 去练习）；
 * 右栏：练习历史（最近练习：名称 / 类型 / 日期 / 继续做题·已完成）+ 四个快捷入口（预测分 / 错题 / 笔记 / 收藏）。
 * 全部数据本地离线可用，无广告、无会员位。
 */
import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { BookOpen, ChevronRight, FileText, ListChecks, NotebookPen, Shuffle, Star, Target, Zap } from 'lucide-react';
import { invoke } from '@renderer/lib/ipc';
import { KnowledgeTree, type KnowledgePracticeTarget } from '@renderer/components/catalog/KnowledgeTree';
import type { OverviewStats, PracticeSessionSummary, SubModuleCatalogRow } from '@shared/types';
import { EXAM_MODULE_LABELS } from '@shared/types';

/** 快速练习：行测六模块混合 15 题（主科各 3 题，常识 / 政治理论偏少） */
const QUICK_PRACTICE_COUNTS: Record<string, number> = {
  verbal: 3,
  quantitative: 3,
  judgment: 3,
  data_analysis: 3,
  common_knowledge: 2,
  political_theory: 1
};

const QUICK_PER_SUBMODULE = 15;
const QUICK_PER_MODULE = 15;

function dateDot(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;
}

function modeTag(mode: PracticeSessionSummary['mode']): string {
  if (mode === 'paper') return '试卷';
  if (mode === 'special_drill') return '专题';
  return '练习';
}

const QUICK_STATS = [
  {
    to: '/analysis',
    key: 'score',
    color: 'bg-[#5B8CFF]',
    icon: <Zap size={13} />,
    label: '预测分'
  },
  {
    to: '/wrongbook',
    key: 'wrong',
    color: 'bg-[#FF6B6B]',
    icon: <BookOpen size={13} />,
    label: '错题'
  },
  {
    to: '/notes',
    key: 'notes',
    color: 'bg-[#27C38A]',
    icon: <NotebookPen size={13} />,
    label: '笔记'
  },
  {
    to: '/wrongbook?tab=favorite',
    key: 'favorite',
    color: 'bg-[#FFA640]',
    icon: <Star size={13} />,
    label: '收藏'
  }
] as const;

export function HomePage(): JSX.Element {
  const navigate = useNavigate();
  const [stats, setStats] = useState<OverviewStats | null>(null);
  const [recent, setRecent] = useState<PracticeSessionSummary[]>([]);
  const [treeRows, setTreeRows] = useState<SubModuleCatalogRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const [overview, sessions, catalog] = await Promise.all([
        invoke('analytics:overview', {}),
        invoke('session:list', { page: 1, pageSize: 5 }),
        invoke('analytics:subModuleCatalog', {})
      ]);
      setStats(overview.stats);
      setRecent(sessions.items);
      setTreeRows(catalog.rows);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  /** 知识点树「去练习」：模块级 = 模块均衡抽题；知识点级 = 考点专项 */
  const startPractice = async (target: KnowledgePracticeTarget): Promise<void> => {
    setError(null);
    setBusy(true);
    try {
      const config =
        target.subModule === null
          ? {
              mode: 'module_balance' as const,
              moduleCounts: { [target.module]: QUICK_PER_MODULE },
              excludeRecentDays: 0
            }
          : {
              mode: 'sub_module' as const,
              module: target.module,
              subModule: target.subModule,
              totalQuestions: QUICK_PER_SUBMODULE,
              scope: 'all' as const,
              excludeRecentDays: 0
            };
      const res = await invoke('paper:composeAndStart', config);
      navigate(`/practice/${res.sessionId}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  /** 快速练习：一键开始跨模块混合练习（走默认避重窗口，优先出最近没做过的题） */
  const quickStart = async (): Promise<void> => {
    setError(null);
    setBusy(true);
    try {
      const res = await invoke('paper:composeAndStart', {
        mode: 'module_balance',
        moduleCounts: QUICK_PRACTICE_COUNTS
      });
      navigate(`/practice/${res.sessionId}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const statValue = (key: 'score' | 'wrong' | 'notes' | 'favorite'): string => {
    if (loading && stats === null) return '—';
    if (key === 'score') return `${(stats?.scoreEstimate ?? 0).toFixed(1)}/100`;
    if (key === 'wrong') return String(stats?.wrongCount ?? 0);
    if (key === 'notes') return String(stats?.noteCount ?? 0);
    return String(stats?.favoriteCount ?? 0);
  };

  return (
    <div className="mx-auto max-w-6xl space-y-4 p-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">题库工作台</h1>
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-500">
            <span>题库 {loading && stats === null ? '—' : (stats?.totalQuestions ?? 0)} 题</span>
            <span>练习 {loading && stats === null ? '—' : (stats?.totalSessions ?? 0)} 次</span>
            <span>累计作答 {loading && stats === null ? '—' : (stats?.totalAnswers ?? 0)} 题</span>
            <span>
              总正确率 {loading && stats === null ? '—' : `${Math.round((stats?.overallAccuracy ?? 0) * 100)}%`}
            </span>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="rounded-md bg-slate-100 px-2 py-1 text-slate-600 dark:bg-slate-700 dark:text-slate-300">
            连续学习{' '}
            <b className="text-[#4775FE] dark:text-blue-300">{loading && stats === null ? '—' : (stats?.streakDays ?? 0)}</b> 天
          </span>
          <span className="rounded-md bg-slate-100 px-2 py-1 text-slate-600 dark:bg-slate-700 dark:text-slate-300">
            今日 {loading && stats === null ? '—' : (stats?.todayAnswers ?? 0)} 题 ·{' '}
            {loading && stats === null ? '—' : (stats?.todaySessions ?? 0)} 场
          </span>
          <Link to="/questions" className="ml-1 text-blue-600 hover:underline dark:text-blue-400">
            题库管理
          </Link>
          <Link to="/drills" className="text-blue-600 hover:underline dark:text-blue-400">
            专题练习
          </Link>
          <Link to="/analysis" className="text-blue-600 hover:underline dark:text-blue-400">
            学习分析
          </Link>
        </div>
      </header>

      {error !== null && (
        <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-300">
          {error}
        </div>
      )}

      <div className="grid gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        {/* ================= 左栏 ================= */}
        <div className="min-w-0 space-y-4">
          {/* 三张入口卡（粉笔：蓝 快速练习 / 绿 历年试卷 / 黄 智能组卷） */}
          <div className="grid grid-cols-3 gap-3">
            <button
              type="button"
              onClick={() => void quickStart()}
              disabled={busy}
              className="relative overflow-hidden rounded-xl bg-gradient-to-br from-[#5B8CFF] to-[#8FB0FF] p-4 text-left text-white shadow-sm transition-transform hover:-translate-y-0.5 disabled:opacity-70"
            >
              <Zap size={22} className="mb-5 opacity-90" />
              <div className="text-base font-semibold">快速练习</div>
              <div className="mt-0.5 text-xs text-white/80">15 题跨模块 · 一键开始</div>
            </button>
            <Link
              to="/papers"
              className="relative overflow-hidden rounded-xl bg-gradient-to-br from-[#27C38A] to-[#5BDCAC] p-4 text-left text-white shadow-sm transition-transform hover:-translate-y-0.5"
            >
              <FileText size={22} className="mb-5 opacity-90" />
              <div className="text-base font-semibold">历年试卷</div>
              <div className="mt-0.5 text-xs text-white/80">整卷练习 · 做过有记录</div>
            </Link>
            <Link
              to="/compose"
              className="relative overflow-hidden rounded-xl bg-gradient-to-br from-[#FFA640] to-[#FFC873] p-4 text-left text-white shadow-sm transition-transform hover:-translate-y-0.5"
            >
              <Shuffle size={22} className="mb-5 opacity-90" />
              <div className="text-base font-semibold">智能组卷</div>
              <div className="mt-0.5 text-xs text-white/80">按模块 / 难度 / 弱项</div>
            </Link>
          </div>

          {/* 专项练习：知识点树 */}
          <section className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-800">
            <div className="flex items-center justify-between bg-gradient-to-r from-[#EEF4FF] to-transparent px-4 py-2.5 dark:from-slate-700/60">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-[#4775FE] dark:text-blue-300">
                <Target size={16} /> 专项练习
              </h2>
              <Link
                to="/catalog"
                className="flex items-center gap-1 text-xs text-slate-500 hover:text-[#4775FE] dark:text-slate-400"
              >
                <ListChecks size={13} /> 考点目录
              </Link>
            </div>
            <div className="px-4 py-2">
              {loading && treeRows.length === 0 ? (
                <p className="py-6 text-center text-sm text-slate-400">加载知识点…</p>
              ) : treeRows.length === 0 ? (
                <p className="py-6 text-center text-sm text-slate-400">
                  题库还是空的，先到「题库管理」导入题目，这里会按知识点自动归类。
                </p>
              ) : (
                <KnowledgeTree rows={treeRows} defaultCollapsed onPractice={(t) => void startPractice(t)} />
              )}
            </div>
          </section>
        </div>

        {/* ================= 右栏 ================= */}
        <div className="min-w-0 space-y-4">
          {/* 练习历史 */}
          <section className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-800">
            <div className="flex items-center justify-between px-4 py-3">
              <h2 className="text-sm font-semibold">练习历史</h2>
              <Link
                to="/history"
                className="flex items-center text-xs text-slate-500 hover:text-[#4775FE] dark:text-slate-400"
              >
                全部 <ChevronRight size={13} />
              </Link>
            </div>
            {loading && recent.length === 0 ? (
              <p className="px-4 pb-4 text-sm text-slate-400">加载中…</p>
            ) : recent.length === 0 ? (
              <p className="px-4 pb-4 text-sm text-slate-500">还没有练习记录。先从「快速练习」来一组 15 题。</p>
            ) : (
              <ul className="divide-y divide-slate-100 dark:divide-slate-700/60">
                {recent.map((s) => {
                  const done = s.finishedAt !== null;
                  const score =
                    done && s.answeredCount > 0 ? Math.round((s.correctCount / s.answeredCount) * 100) : null;
                  return (
                    <li key={s.id}>
                      <Link
                        to={`/practice/${s.id}`}
                        className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-slate-50 dark:hover:bg-slate-700/40"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-sm font-medium">{s.title}</div>
                          <div className="mt-0.5 flex items-center gap-1.5 text-xs text-slate-500">
                            <span className="rounded bg-blue-50 px-1.5 py-0.5 text-[10px] text-[#4775FE] dark:bg-blue-900/40 dark:text-blue-300">
                              {modeTag(s.mode)}
                            </span>
                            <span>{dateDot(s.startedAt)}</span>
                            {score !== null && <span className="text-slate-400">· {score} 分</span>}
                          </div>
                        </div>
                        {done ? (
                          <span className="shrink-0 rounded-full bg-slate-100 px-2.5 py-1 text-xs text-slate-500 dark:bg-slate-700 dark:text-slate-300">
                            已完成
                          </span>
                        ) : (
                          <span className="shrink-0 rounded-full bg-red-50 px-2.5 py-1 text-xs text-red-500 dark:bg-red-900/30 dark:text-red-300">
                            继续做题
                          </span>
                        )}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {/* 四个快捷入口：预测分 / 错题 / 笔记 / 收藏 */}
          <section className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-800">
            <ul className="divide-y divide-slate-100 dark:divide-slate-700/60">
              {QUICK_STATS.map((item) => (
                <li key={item.label}>
                  <Link
                    to={item.to}
                    className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-slate-50 dark:hover:bg-slate-700/40"
                  >
                    <span className={`flex h-6 w-6 items-center justify-center rounded text-white ${item.color}`}>
                      {item.icon}
                    </span>
                    <span className="flex-1 text-sm">{item.label}</span>
                    <span className="text-sm font-semibold text-slate-700 dark:text-slate-200">
                      {statValue(item.key)}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          </section>

          <p className="text-xs text-slate-400">
            行测模块：{Object.entries(EXAM_MODULE_LABELS).slice(0, 6).map(([, v]) => v).join(' / ')}
          </p>
        </div>
      </div>
    </div>
  );
}
