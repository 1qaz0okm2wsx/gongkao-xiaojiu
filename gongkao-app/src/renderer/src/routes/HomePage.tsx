/**
 * routes/HomePage.tsx — 题库工作台首页（对标粉笔题库首页的登录后版式）。
 *
 * 结构（与粉笔一致，桌面端不再用左侧栏重复这些入口）：
 * 顶部 行测 / 申论 页签；入口卡（快速练习 / 历年试卷 / 智能组卷）+「专项练习」知识点树。
 * 练习历史 / 错题 / 笔记 / 收藏统一放在「学习报告」，首页不再重复。
 * 全部数据本地离线可用，无广告、无会员位。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { FileText, Shuffle, SlidersHorizontal, Target, Zap } from 'lucide-react';
import { invoke } from '@renderer/lib/ipc';
import { HomeTopicTree, type HomeTopicTarget } from '@renderer/components/catalog/HomeTopicTree';
import { RecentPracticeStrip } from '@renderer/components/home/RecentPracticeStrip';
import { ComposeDialog } from '@renderer/components/practice/ComposeDialog';
import {
  CustomPracticeDialog,
  DEFAULT_CUSTOM_PRACTICE,
  customYearFrom,
  difficultyRangeFromAccuracy,
  resolveCustomPracticeCount,
  sanitizeCustomPractice,
  type CustomPracticeSettings
} from '@renderer/components/practice/CustomPracticeDialog';
import { QuickPracticeDialog } from '@renderer/components/practice/QuickPracticeDialog';
import { useReloadOnContentChange } from '@renderer/lib/contentRefresh';
import { confirmDialog } from '@renderer/components/common/confirm';
import { KV_KEY_CUSTOM_PRACTICE } from '@shared/constants';
import type { OverviewStats, SubModuleCatalogRow } from '@shared/types';
import { EXAM_MODULE_LABELS } from '@shared/types';

export function HomePage(): JSX.Element {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [stats, setStats] = useState<OverviewStats | null>(null);
  const [treeRows, setTreeRows] = useState<SubModuleCatalogRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  // 防重入：busy 的 setState 是异步的，快速双击仍会发出两次开练请求，
  // 产生一个无法再进入的孤儿会话。用同步 ref 在调用入口拦截。
  const startingRef = useRef(false);
  // 行测 / 申论 页签：影响下方入口卡与专项练习知识树的展示范围
  const [section, setSection] = useState<'xingce' | 'shenlun'>(
    searchParams.get('section') === 'shenlun' ? 'shenlun' : 'xingce'
  );
  // 智能组卷弹窗：选择出题年份后直接生成试卷（粉笔式流程）
  const [composeOpen, setComposeOpen] = useState(searchParams.get('compose') === '1');
  const [quickOpen, setQuickOpen] = useState(false);
  const [customOpen, setCustomOpen] = useState(false);
  const [customSettings, setCustomSettings] = useState<CustomPracticeSettings>(
    DEFAULT_CUSTOM_PRACTICE
  );

  const load = useCallback(async (isCancelled?: () => boolean): Promise<void> => {
    const cancelled = (): boolean => isCancelled?.() ?? false;
    if (cancelled()) return;
    setLoading(true);
    try {
      const [overview, catalog] = await Promise.all([
        invoke('analytics:overview', {}),
        invoke('analytics:subModuleCatalog', {})
      ]);
      if (cancelled()) return;
      setStats(overview.stats);
      setTreeRows(catalog.rows);
      setError(null);
    } catch (e) {
      if (!cancelled()) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (!cancelled()) setLoading(false);
    }
  }, []);

  useReloadOnContentChange(load);

  // 专项练习自定义设置：只作用于专项题库，快速练习仍固定使用历年试卷。
  useEffect(() => {
    let cancelled = false;
    void invoke('settings:get', { key: KV_KEY_CUSTOM_PRACTICE })
      .then((res) => {
        if (cancelled || res.value === null || res.value === '') return;
        try {
          setCustomSettings(sanitizeCustomPractice(JSON.parse(res.value)));
        } catch {
          // 旧格式/损坏时使用默认设置
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const target = searchParams.get('section');
    if (target === 'shenlun' || target === 'xingce') setSection(target);
    if (searchParams.get('compose') === '1') setComposeOpen(true);
  }, [searchParams]);

  useEffect(() => {
    let cancelled = false;
    void load(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [load]);

  /** 行测 / 申论 页签：只取对应模块的考点，模块本身即使 0 题也由 HomeTopicTree 固定展示 */
  const visibleTreeRows = useMemo(() => {
    return treeRows.filter((r) =>
      section === 'shenlun' ? r.module.startsWith('shenlun_') : !r.module.startsWith('shenlun_')
    );
  }, [treeRows, section]);

  /** 知识点树「去练习」：模块级 = 模块均衡抽题；知识点级 = 考点专项 */
  const startPractice = async (target: HomeTopicTarget): Promise<void> => {
    if (startingRef.current) return;
    const hasQuestions =
      target.subModule === null
        ? visibleTreeRows.some((row) => row.module === target.module && row.total > 0)
        : visibleTreeRows.some(
            (row) =>
              row.module === target.module &&
              row.subModule === target.subModule &&
              row.total > 0
          );
    if (!hasQuestions) {
      setError(
        `「${target.subModule ?? EXAM_MODULE_LABELS[target.module] ?? target.module}」暂无专项题目。`
      );
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    startingRef.current = true;
    setError(null);
    setBusy(true);
    try {
      const yearFrom = customYearFrom(customSettings.yearRange);
      const { difficultyMin, difficultyMax } = difficultyRangeFromAccuracy(
        customSettings.accuracyMin,
        customSettings.accuracyMax
      );
      const count = resolveCustomPracticeCount(customSettings, target.module);
      const config =
        target.subModule === null
          ? {
              mode: 'module_balance' as const,
              moduleCounts: { [target.module]: count },
              yearFrom,
              excludeRecentDays: 30,
              // 专项练习只使用专项题库；历年试卷只属于快速练习/智能组卷，绝不互相混用。
              poolScope: 'topic' as const,
            }
          : {
              mode: 'sub_module' as const,
              module: target.module,
              subModule: target.subModule,
              totalQuestions: count,
              scope: 'all' as const,
              yearFrom,
              difficultyMin,
              difficultyMax,
              excludeRecentDays: 30,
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

      <RecentPracticeStrip />

      <div className="grid gap-4">
        {/* ================= 左栏 ================= */}
        <div className="min-w-0 space-y-4">
          {/* 入口卡（粉笔：蓝 快速练习 / 绿 历年试卷 / 黄 智能组卷）；申论只有历年试卷 + 智能组卷 */}
          <div className={`grid gap-3 ${section === 'xingce' ? 'grid-cols-3' : 'grid-cols-2'}`}>
            {section === 'xingce' ? (
              <button
                type="button"
                onClick={() => setQuickOpen(true)}
                disabled={busy}
                className="relative overflow-hidden rounded-xl bg-gradient-to-br from-[#5B8CFF] to-[#8FB0FF] p-4 text-left text-white shadow-sm transition-transform hover:-translate-y-0.5 disabled:opacity-70"
              >
                <Zap size={22} className="mb-5 opacity-90" />
                <div className="text-base font-semibold">快速练习</div>
                <div className="mt-0.5 text-xs text-white/80">自选题量 / 模块 / 题库</div>
              </button>
            ) : null}

            <Link
              to={section === 'xingce' ? '/papers' : '/papers?section=shenlun'}
              className="relative overflow-hidden rounded-xl bg-gradient-to-br from-[#27C38A] to-[#5BDCAC] p-4 text-left text-white shadow-sm transition-transform hover:-translate-y-0.5"
            >
              <FileText size={22} className="mb-5 opacity-90" />
              <div className="text-base font-semibold">历年试卷</div>
              <div className="mt-0.5 text-xs text-white/80">
                {section === 'xingce' ? '整卷练习 · 做过有记录' : '申论整卷 · 做过有记录'}
              </div>
            </Link>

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
                <button
                  type="button"
                  onClick={() => setCustomOpen(true)}
                  className="flex items-center gap-1 hover:text-[#4775FE]"
                >
                  <SlidersHorizontal size={13} /> 自定义做题设置
                </button>
              </div>
            </div>
            <div className="px-4 py-1">
              {loading && treeRows.length === 0 ? (
                <p className="py-6 text-center text-sm text-slate-400">加载知识点…</p>
              ) : (
                <>
                  <HomeTopicTree
                    key={section}
                    section={section}
                    rows={visibleTreeRows}
                    onPractice={(t) => void startPractice(t)}
                  />
                  {visibleTreeRows.length === 0 && (
                    <p className="border-t border-slate-100 px-2 py-3 text-xs text-slate-400 dark:border-slate-700">
                      专题题库暂无题目；历年试卷的题目只在「历年试卷」中按卷练习，不计入这里。
                    </p>
                  )}
                </>
              )}
            </div>
          </section>
        </div>

      </div>

      {/* 快速练习：题量 / 模块 / 题库来源 */}
      <QuickPracticeDialog open={quickOpen} onClose={() => setQuickOpen(false)} />

      {/* 专项练习自定义刷题：只作用于专项题库 */}
      <CustomPracticeDialog
        open={customOpen}
        section={section}
        initial={customSettings}
        onClose={() => setCustomOpen(false)}
        onSave={async (next) => {
          // F19-20：先等主进程确认真写入 app_kv，成功后才更新内存态并关闭弹窗；
          // 失败时抛给弹窗显示原因（此前 catch 吞错 → 界面假装已保存，重启后静默回退）。
          await invoke('settings:set', {
            key: KV_KEY_CUSTOM_PRACTICE,
            value: JSON.stringify(next)
          });
          setCustomSettings(next);
          setCustomOpen(false);
        }}
      />

      {/* 智能组卷：设置出题年份 → 生成试卷 → 直接进入做题 */}
      <ComposeDialog
        open={composeOpen}
        section={section}
        onClose={() => {
          setComposeOpen(false);
          // 弱项卡通过 ?compose=1 打开弹窗；关掉后清掉参数，刷新不会再次自动弹出。
          if (searchParams.get('compose') === '1') navigate('/home', { replace: true });
        }}
      />
    </div>
  );
}
