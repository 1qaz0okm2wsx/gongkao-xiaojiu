/**
 * routes/HomePage.tsx — 题库工作台首页（对标粉笔题库首页的登录后版式）。
 *
 * 结构（与粉笔一致，桌面端不再用左侧栏重复这些入口）：
 * 顶部 行测 / 申论 页签；左栏三张入口卡（快速练习 / 历年试卷 / 智能组卷）+「专项练习」知识点树；
 * 右栏练习历史 + 四个数据入口（预测分 / 错题 / 笔记 / 收藏）。
 * 全部数据本地离线可用，无广告、无会员位。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  BookOpen,
  ChevronRight,
  FileText,
  ListChecks,
  NotebookPen,
  Shuffle,
  Sparkles,
  Star,
  Target,
  Zap
} from 'lucide-react';
import { invoke } from '@renderer/lib/ipc';
import { KnowledgeTree, type KnowledgePracticeTarget } from '@renderer/components/catalog/KnowledgeTree';
import { ComposeDialog } from '@renderer/components/practice/ComposeDialog';
import { useReloadOnContentChange } from '@renderer/lib/contentRefresh';
import { confirmDialog } from '@renderer/components/common/confirm';
import type { OverviewStats, PracticeSessionSummary, SubModuleCatalogRow } from '@shared/types';
import { SHENLUN_MODULES } from '@shared/types';

/** 快速练习：行测六模块混合 15 题（主科各 3 题，常识 / 政治理论偏少） */
const QUICK_PRACTICE_COUNTS: Record<string, number> = {
  verbal: 3,
  quantitative: 3,
  judgment: 3,
  data_analysis: 3,
  common_knowledge: 2,
  political_theory: 1
};

/** 申论专项：五个申论模块各 1 题 */
const SHENLUN_PRACTICE_COUNTS: Record<string, number> = Object.fromEntries(
  SHENLUN_MODULES.map((module) => [module, 1])
) as Record<string, number>;

const QUICK_PER_SUBMODULE = 15;
const QUICK_PER_MODULE = 15;

/**
 * 专项练习模块展示顺序：与粉笔首页一致（政治理论 → 常识 → 言语 → 数量 → 判断 → 资料），
 * 申论按 归纳概括 → 综合分析 → 提出对策 → 文章写作 → 应用文写作。
 */
const MODULE_DISPLAY_ORDER: ReadonlyArray<string> = [
  'political_theory',
  'common_knowledge',
  'verbal',
  'quantitative',
  'judgment',
  'data_analysis',
  ...SHENLUN_MODULES
];

function dateDot(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;
}

function modeTag(mode: PracticeSessionSummary['mode']): string {
  if (mode === 'paper') return '试卷';
  if (mode === 'special_drill') return '专题';
  return '练习';
}

/** 练习用时：不足 1 分钟按秒展示，其余四舍五入到分钟 */
function durationText(seconds: number): string | null {
  if (seconds <= 0) return null;
  if (seconds < 60) return `用时 ${seconds} 秒`;
  return `用时 ${Math.round(seconds / 60)} 分`;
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
  // 防重入：busy 的 setState 是异步的，快速双击仍会发出两次开练请求，
  // 产生一个无法再进入的孤儿会话。用同步 ref 在调用入口拦截。
  const startingRef = useRef(false);
  // 行测 / 申论 页签：影响下方入口卡与专项练习知识树的展示范围
  const [section, setSection] = useState<'xingce' | 'shenlun'>('xingce');
  // 智能组卷弹窗：选择出题年份后直接生成试卷（粉笔式流程）
  const [composeOpen, setComposeOpen] = useState(false);

  const load = useCallback(async (isCancelled?: () => boolean): Promise<void> => {
    const cancelled = (): boolean => isCancelled?.() ?? false;
    if (cancelled()) return;
    setLoading(true);
    try {
      const [overview, sessions, catalog] = await Promise.all([
        invoke('analytics:overview', {}),
        // 多取几条再过滤：背题会话不算练习，不进入首页「练习历史」（完整记录仍在练习历史页）
        invoke('session:list', { page: 1, pageSize: 20 }),
        invoke('analytics:subModuleCatalog', {})
      ]);
      if (cancelled()) return;
      setStats(overview.stats);
      setRecent(sessions.items.filter((s) => !s.studyMode).slice(0, 5));
      setTreeRows(catalog.rows);
      setError(null);
    } catch (e) {
      if (!cancelled()) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (!cancelled()) setLoading(false);
    }
  }, []);

  useReloadOnContentChange(load);

  useEffect(() => {
    let cancelled = false;
    void load(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [load]);

  /** 行测 / 申论 页签：只展示对应模块，并按粉笔首页顺序排列 */
  const visibleTreeRows = useMemo(() => {
    const orderOf = (module: string): number => {
      const index = MODULE_DISPLAY_ORDER.indexOf(module);
      return index === -1 ? 999 : index;
    };
    return treeRows
      .filter((r) =>
        section === 'shenlun' ? r.module.startsWith('shenlun_') : !r.module.startsWith('shenlun_')
      )
      // Array.prototype.sort 稳定：同一模块内保留后端给出的知识点顺序
      .slice()
      .sort((a, b) => orderOf(a.module) - orderOf(b.module));
  }, [treeRows, section]);

  /** 知识点树「去练习」：模块级 = 模块均衡抽题；知识点级 = 考点专项 */
  /** 快速练习 / 申论专项：题库为空时先从历年试卷 JSON（内容包）按需取题 */
  const ensurePaperPool = async (): Promise<void> => {
    if (stats !== null && stats.totalQuestions > 0) return;
    setError(null);
    try {
      await invoke('content:ensureBundled', {});
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const startPractice = async (target: KnowledgePracticeTarget): Promise<void> => {
    if (startingRef.current) return;
    startingRef.current = true;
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
      if (res.warnings.length > 0) {
        const proceed = await confirmDialog({
          title: '组卷提示',
          message: `${res.warnings.join('\n')}\n\n是否仍按当前结果开始练习？`,
          confirmText: '开始练习',
          cancelText: '返回调整'
        });
        if (!proceed) {
          await invoke('session:delete', { ids: [res.sessionId] }).catch(() => undefined);
          return;
        }
      }
      navigate(`/practice/${res.sessionId}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      startingRef.current = false;
      setBusy(false);
    }
  };

  /** 快速练习：一键开始跨模块混合练习（走默认避重窗口，优先出最近没做过的题） */
  const quickStart = async (): Promise<void> => {
    if (startingRef.current) return;
    startingRef.current = true;
    setError(null);
    setBusy(true);
    try {
      await ensurePaperPool();
      const res = await invoke('paper:composeAndStart', {
        mode: 'module_balance',
        moduleCounts: QUICK_PRACTICE_COUNTS
      });
      if (res.warnings.length > 0) {
        const proceed = await confirmDialog({
          title: '组卷提示',
          message: `${res.warnings.join('\n')}\n\n是否仍按当前结果开始练习？`,
          confirmText: '开始练习',
          cancelText: '返回调整'
        });
        if (!proceed) {
          await invoke('session:delete', { ids: [res.sessionId] }).catch(() => undefined);
          return;
        }
      }
      navigate(`/practice/${res.sessionId}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      startingRef.current = false;
      setBusy(false);
    }
  };

  /** 申论专项：五个申论模块各抽 1 题 */
  const shenlunStart = async (): Promise<void> => {
    if (startingRef.current) return;
    startingRef.current = true;
    setError(null);
    setBusy(true);
    try {
      await ensurePaperPool();
      const res = await invoke('paper:composeAndStart', {
        mode: 'module_balance',
        moduleCounts: SHENLUN_PRACTICE_COUNTS,
        excludeRecentDays: 0
      });
      if (res.warnings.length > 0) {
        const proceed = await confirmDialog({
          title: '组卷提示',
          message: `${res.warnings.join('\n')}\n\n是否仍按当前结果开始练习？`,
          confirmText: '开始练习',
          cancelText: '返回调整'
        });
        if (!proceed) {
          await invoke('session:delete', { ids: [res.sessionId] }).catch(() => undefined);
          return;
        }
      }
      navigate(`/practice/${res.sessionId}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      startingRef.current = false;
      setBusy(false);
    }
  };

  const statValue = (key: 'score' | 'wrong' | 'notes' | 'favorite'): string => {
    if (loading && stats === null) return '—';
    // 接口失败时不要显示 0 让用户误以为数据清零
    if (error !== null && stats === null) return '—';
    if (key === 'score') return `${(stats?.scoreEstimate ?? 0).toFixed(1)}/100`;
    if (key === 'wrong') return String(stats?.wrongCount ?? 0);
    if (key === 'notes') return String(stats?.noteCount ?? 0);
    return String(stats?.favoriteCount ?? 0);
  };

  const statNum = (value: number | undefined): string =>
    loading && stats === null ? '—' : String(value ?? 0);

  return (
    <div className="mx-auto max-w-[1200px] space-y-4 p-6">
      {/* 行测 / 申论 + 学习概览（粉笔首页顶部：页签在左，统计在右） */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex items-center gap-1" role="tablist" aria-label="考试科目">
          {(
            [
              ['xingce', '行测'],
              ['shenlun', '申论']
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={section === key}
              onClick={() => setSection(key)}
              className={`rounded-md px-5 py-1.5 text-sm transition-colors ${
                section === key
                  ? 'bg-[#4775FE] font-medium text-white shadow-sm'
                  : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-700'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
          <span>题库 {statNum(stats?.topicQuestionCount)} 题</span>
          <span>练习 {statNum(stats?.totalSessions)} 次</span>
          <span>累计作答 {statNum(stats?.totalAnswers)} 题</span>
          <span>
            总正确率{' '}
            {loading && stats === null ? '—' : `${Math.round((stats?.overallAccuracy ?? 0) * 100)}%`}
          </span>
          <span>
            连续学习 <b className="text-[#4775FE] dark:text-blue-300">{statNum(stats?.streakDays)}</b> 天
          </span>
          <span>
            今日 {statNum(stats?.todayAnswers)} 题 · {statNum(stats?.todaySessions)} 场
          </span>
        </div>
      </div>

      {error !== null && (
        <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-300">
          {error}
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        {/* ================= 左栏 ================= */}
        <div className="min-w-0 space-y-4">
          {/* 三张入口卡（粉笔：蓝 快速练习 / 绿 历年试卷 / 黄 智能组卷） */}
          <div className="grid grid-cols-3 gap-3">
            {section === 'xingce' ? (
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
            ) : (
              <Link
                to="/papers?section=shenlun"
                className="relative overflow-hidden rounded-xl bg-gradient-to-br from-[#27C38A] to-[#5BDCAC] p-4 text-left text-white shadow-sm transition-transform hover:-translate-y-0.5"
              >
                <FileText size={22} className="mb-5 opacity-90" />
                <div className="text-base font-semibold">历年试卷</div>
                <div className="mt-0.5 text-xs text-white/80">申论整卷 · 做过有记录</div>
              </Link>
            )}

            {section === 'xingce' ? (
              <Link
                to="/papers"
                className="relative overflow-hidden rounded-xl bg-gradient-to-br from-[#27C38A] to-[#5BDCAC] p-4 text-left text-white shadow-sm transition-transform hover:-translate-y-0.5"
              >
                <FileText size={22} className="mb-5 opacity-90" />
                <div className="text-base font-semibold">历年试卷</div>
                <div className="mt-0.5 text-xs text-white/80">整卷练习 · 做过有记录</div>
              </Link>
            ) : (
              <button
                type="button"
                onClick={() => void shenlunStart()}
                disabled={busy}
                className="relative overflow-hidden rounded-xl bg-gradient-to-br from-[#5B8CFF] to-[#8FB0FF] p-4 text-left text-white shadow-sm transition-transform hover:-translate-y-0.5 disabled:opacity-70"
              >
                <Sparkles size={22} className="mb-5 opacity-90" />
                <div className="text-base font-semibold">申论专项</div>
                <div className="mt-0.5 text-xs text-white/80">5 个模块 · 各 1 题</div>
              </button>
            )}

            <button
              type="button"
              onClick={() => setComposeOpen(true)}
              disabled={busy}
              className="relative overflow-hidden rounded-xl bg-gradient-to-br from-[#FFA640] to-[#FFC873] p-4 text-left text-white shadow-sm transition-transform hover:-translate-y-0.5 disabled:opacity-70"
            >
              <Shuffle size={22} className="mb-5 opacity-90" />
              <div className="text-base font-semibold">智能组卷</div>
              <div className="mt-0.5 text-xs text-white/80">按年份 / 模块 / 难度</div>
            </button>
          </div>

          {/* 专项练习：知识点树（默认全部展开，与粉笔一致） */}
          <section className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-800">
            <div className="flex flex-wrap items-center justify-between gap-2 bg-gradient-to-r from-[#EEF4FF] to-transparent px-4 py-2.5 dark:from-slate-700/60">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-[#4775FE] dark:text-blue-300">
                <Target size={16} /> 专项练习
                <span className="text-xs font-normal text-slate-400 dark:text-slate-500">
                  题库 {statNum(stats?.topicQuestionCount)} 题
                </span>
              </h2>
              <div className="flex flex-wrap items-center gap-3 text-xs text-slate-500 dark:text-slate-400">
                <span className="hidden text-[11px] text-slate-400 sm:inline">已做 / 总题量</span>
                <Link to="/questions" className="flex items-center gap-1 hover:text-[#4775FE]">
                  <BookOpen size={13} /> 题库管理
                </Link>
                <Link to="/drills" className="flex items-center gap-1 hover:text-[#4775FE]">
                  <Sparkles size={13} /> 专题练习
                </Link>
                <Link to="/catalog" className="flex items-center gap-1 hover:text-[#4775FE]">
                  <ListChecks size={13} /> 考点目录
                </Link>
              </div>
            </div>
            <div className="px-4 py-1">
              {loading && treeRows.length === 0 ? (
                <p className="py-6 text-center text-sm text-slate-400">加载知识点…</p>
              ) : visibleTreeRows.length === 0 ? (
                <p className="py-6 text-center text-sm text-slate-400">
                  {treeRows.length === 0
                    ? '专题题库暂时没有题目。历年试卷的题目只在「历年试卷」中按卷练习，不计入这里。'
                    : section === 'shenlun'
                      ? '还没有申论知识点，导入申论题目后会按考点自动归类。'
                      : '当前分类下还没有知识点。'}
                </p>
              ) : (
                <KnowledgeTree
                  key={section}
                  rows={visibleTreeRows}
                  defaultCollapsed={false}
                  onPractice={(t) => void startPractice(t)}
                />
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
                  // 得分分母只算有客观判分的作答：纯申论场次显示「—」而不是 0 分
                  const score =
                    done && !s.studyMode && s.judgedCount > 0
                      ? Math.round((s.correctCount / s.judgedCount) * 100)
                      : null;
                  const timeText = durationText(s.totalTimeSeconds);
                  return (
                    <li key={s.id}>
                      <Link
                        to={`/practice/${s.id}`}
                        className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-slate-50 dark:hover:bg-slate-700/40"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-sm font-medium">{s.title}</div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-slate-500">
                            <span className="rounded bg-blue-50 px-1.5 py-0.5 text-[10px] text-[#4775FE] dark:bg-blue-900/40 dark:text-blue-300">
                              {modeTag(s.mode)}
                            </span>
                            <span>{dateDot(s.startedAt)}</span>
                            <span className="text-slate-400">· {s.totalQuestions} 题</span>
                            {timeText !== null && <span className="text-slate-400">· {timeText}</span>}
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
        </div>
      </div>

      {/* 智能组卷：设置出题年份 → 生成试卷 → 直接进入做题 */}
      <ComposeDialog
        open={composeOpen}
        section={section}
        onClose={() => setComposeOpen(false)}
      />
    </div>
  );
}
