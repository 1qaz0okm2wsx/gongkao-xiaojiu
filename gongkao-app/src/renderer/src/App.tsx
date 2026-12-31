/**
 * App.tsx — 路由与全局布局（提示词 2：routes/ 题库 / 练习 / 分析 / 笔记 / 设置）。
 */
import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import {
  HashRouter,
  Link,
  Navigate,
  Outlet,
  Route,
  Routes,
  useLocation,
  useNavigate
} from 'react-router-dom';
import {
  BarChart3,
  Home,
  Search,
  Settings as SettingsIcon
} from 'lucide-react';
import { useSettingsStore } from '@renderer/stores/settingsStore';
import { invoke, onEvent } from '@renderer/lib/ipc';
import { useContentProgress } from '@renderer/lib/useContentProgress';
import { ContentVersionContext } from '@renderer/lib/contentRefresh';
import { ErrorBoundary } from '@renderer/components/ErrorBoundary';
import { ConfirmHost } from '@renderer/components/common/ConfirmHost';
import { StartupStatus } from '@renderer/components/StartupStatus';
import { UserDataConflictBanner } from '@renderer/components/UserDataConflictBanner';
import { useI18n } from '@renderer/lib/i18n';
import {
  BackgroundImportStatus,
  type BackgroundImportState
} from '@renderer/components/content/BackgroundImportStatus';
import { RecoveryPage } from '@renderer/routes/RecoveryPage';
import { HomePage } from '@renderer/routes/HomePage';
// §7.3：重页面按路由懒加载（recharts / katex / tiptap / react-virtuoso 等不再进首屏包）
const QuestionBankPage = lazy(() =>
  import('@renderer/routes/QuestionBankPage').then((m) => ({ default: m.QuestionBankPage }))
);
const CatalogPage = lazy(() =>
  import('@renderer/routes/CatalogPage').then((m) => ({ default: m.CatalogPage }))
);
const PapersPage = lazy(() =>
  import('@renderer/routes/PapersPage').then((m) => ({ default: m.PapersPage }))
);
const SourceLibraryPage = lazy(() =>
  import('@renderer/routes/SourceLibraryPage').then((m) => ({ default: m.SourceLibraryPage }))
);
const HistoryPage = lazy(() =>
  import('@renderer/routes/HistoryPage').then((m) => ({ default: m.HistoryPage }))
);
const WrongBookPage = lazy(() =>
  import('@renderer/routes/WrongBookPage').then((m) => ({ default: m.WrongBookPage }))
);
const PracticePage = lazy(() =>
  import('@renderer/routes/PracticePage').then((m) => ({ default: m.PracticePage }))
);
const ComposePage = lazy(() =>
  import('@renderer/routes/ComposePage').then((m) => ({ default: m.ComposePage }))
);
const AnalysisPage = lazy(() =>
  import('@renderer/routes/AnalysisPage').then((m) => ({ default: m.AnalysisPage }))
);
const NotesPage = lazy(() =>
  import('@renderer/routes/NotesPage').then((m) => ({ default: m.NotesPage }))
);
const EssayPage = lazy(() =>
  import('@renderer/routes/EssayPage').then((m) => ({ default: m.EssayPage }))
);
const DrillsPage = lazy(() =>
  import('@renderer/routes/DrillsPage').then((m) => ({ default: m.DrillsPage }))
);
const SettingsPage = lazy(() =>
  import('@renderer/routes/SettingsPage').then((m) => ({ default: m.SettingsPage }))
);
import type { RecoveryStatus } from '@shared/types';

/**
 * 启动门禁状态：
 * - checking：正在向主进程查询数据库健康状态
 * - 内置内容包在后台导入：界面立即可用，右上角显示小进度卡；完成响铃并刷新当前页。
 * - healthy：可以进入应用
 * - unhealthy：数据库不可用，渲染全屏恢复页（不加载 Layout / settingsStore）
 * - error：无法连接主进程（非数据库问题，可重试或仍要进入）
 */
type Boot =
  | { state: 'healthy' }
  | { state: 'unhealthy'; status: RecoveryStatus }
  | { state: 'error'; message: string };

type StartupState = 'preparing' | 'ready' | 'failed';

/** 把未知异常收窄成可展示的提示（只取 message，不展示原始堆栈）。 */
function describeError(error: unknown): string {
  if (error instanceof Error) {
    const message = error.message.trim();
    if (message !== '') return message;
  } else if (typeof error === 'string' && error.trim() !== '') {
    return error.trim();
  }
  return '未知错误';
}

/** 内置包存在且从未导入 / 版本不同步时才需要首次导入。 */
function needsBundledImport(status: RecoveryStatus): boolean {
  // 后端已经逐包检查过「版本 + 卷题关联完整性」：半套库/中途退出也返回 true。
  if (status.bundledPacksNeedImport === true) return true;
  const packs = status.bundledPacks ?? [];
  if (packs.length > 0) {
    // 多包：任一包未落库/版本或题量不符都要补齐，不能只比较「最大包」。
    const imported = new Map((status.importedPacks ?? []).map((state) => [state.packId, state]));
    return packs.some((pack) => {
      const state = imported.get(pack.packId);
      return (
        state === undefined ||
        state.version !== pack.version ||
        state.questionCount !== pack.questionCount
      );
    });
  }
  if (status.bundledPack === null) return false;
  return status.lastPack === null || status.lastPack.version !== status.bundledPack.version;
}

/** 启动阶段的品牌占位（全屏居中，不依赖 Layout 与数据库）。 */
function BootShell({
  title,
  description,
  children
}: {
  title: string;
  description?: string | undefined;
  children?: ReactNode;
}): JSX.Element {
  return (
    <div className="h-full overflow-auto bg-slate-100 dark:bg-slate-900">
      <div className="mx-auto flex min-h-full max-w-lg flex-col items-center justify-center p-6 text-center">
        <div className="card w-full p-6">
          <img
            src="./app-icon.svg"
            alt="公考小究"
            width={56}
            height={56}
            className="mx-auto rounded-xl"
            draggable={false}
          />
          <h1 className="mt-4 text-lg font-semibold">{title}</h1>
          {description !== undefined && (
            <p className="mt-2 text-sm text-slate-500 dark:text-slate-400">{description}</p>
          )}
          {children !== undefined && <div className="mt-5 text-left">{children}</div>}
        </div>
      </div>
    </div>
  );
}

/**
 * 顶部导航（对标粉笔桌面端：不设左侧大侧栏，导航压缩到一条顶栏里）。
 * 历年试卷 / 组卷练习 / 题库都已经在首页内提供入口，不再重复放到顶栏：
 * - 历年试卷 / 智能组卷 → 首页入口卡；
 * - 题库 → 首页「专项练习」本身就是题库视图，管理入口也在该卡片内；
 * - 练习历史 / 错题 / 笔记 / 收藏 → 学习报告的五个页签。
 * 顶栏只保留跨页面的「首页」与「学习报告」。
 */
const NAV_ITEMS: ReadonlyArray<{
  to: string;
  labelKey: 'nav.home' | 'nav.analysis';
  icon: JSX.Element;
}> = [
  { to: '/home', labelKey: 'nav.home', icon: <Home size={16} /> },
  { to: '/analysis', labelKey: 'nav.analysis', icon: <BarChart3 size={16} /> }
];

/** 路由懒加载 fallback（使用 i18n） */
function RouteFallback(): JSX.Element {
  const { t } = useI18n();
  return <div className="p-10 text-center text-sm text-slate-500">{t('loading.page')}</div>;
}

/** 顶部导航「当前页」判定：学习报告包含练习历史 / 错题 / 笔记等子页 */
function isNavActive(to: string, pathname: string): boolean {
  if (to === '/analysis') {
    return ['/analysis', '/history', '/wrongbook', '/notes'].some((p) => pathname.startsWith(p));
  }
  return pathname === to || pathname.startsWith(`${to}/`);
}

function Layout(): JSX.Element {
  const load = useSettingsStore((s) => s.load);
  const { t } = useI18n();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const mainRef = useRef<HTMLElement>(null);
  // 版本号必须来自主进程 app.getVersion()，避免像之前那样在界面里硬编码后忘记随 package.json 更新
  const [version, setVersion] = useState('');
  // 顶栏按试卷名称搜索：提交后直达历年试卷页并按名称过滤（不搜题干，placeholder 已如实写明）
  const [searchKw, setSearchKw] = useState('');

  useEffect(() => {
    let cancelled = false;
    void invoke('app:info', {})
      .then((res) => {
        if (!cancelled) setVersion(res.info.version);
      })
      .catch(() => {
        // 版本展示失败不影响任何功能
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // <main> 是跨路由复用的滚动容器：切换页面时回到顶部，避免沿用上一页的滚动位置
  useEffect(() => {
    mainRef.current?.scrollTo({ top: 0 });
  }, [pathname]);

  const submitSearch = (e: FormEvent<HTMLFormElement>): void => {
    e.preventDefault();
    const kw = searchKw.trim();
    navigate(kw === '' ? '/papers' : `/papers?keyword=${encodeURIComponent(kw)}`);
  };

  return (
    <div className="flex h-full flex-col">
      {/* Q-2 无障碍：键盘用户可一键跳过顶栏直达主内容；焦点可见样式见 global.css */}
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:absolute focus:left-3 focus:top-2 focus:z-[100] focus:rounded-md focus:bg-white focus:px-3 focus:py-1.5 focus:text-sm focus:text-blue-700 focus:shadow-lg dark:focus:bg-slate-800 dark:focus:text-blue-300"
      >
        {t('skipToContent')}
      </a>
      <header className="flex h-14 shrink-0 items-center gap-4 border-b border-slate-200 bg-white px-5 dark:border-slate-700 dark:bg-slate-800">
        <button
          type="button"
          onClick={() => navigate('/home')}
          className="flex shrink-0 items-center gap-2 text-left"
        >
          {/* 正式应用图标（build/icon-source.svg 渲染而来，同一份资源也用于安装包图标与 favicon） */}
          <img
            src="./app-icon.svg"
            alt="公考小究"
            width={26}
            height={26}
            className="shrink-0 rounded-md"
            draggable={false}
          />
          <span className="whitespace-nowrap text-[15px] font-semibold">公考小究</span>
        </button>
        <nav aria-label={t('nav.aria')} className="flex min-w-0 items-center gap-0.5 overflow-x-auto">
          {NAV_ITEMS.map((item) => {
            const active = isNavActive(item.to, pathname);
            return (
              <Link
                key={item.to}
                to={item.to}
                aria-current={active ? 'page' : undefined}
                className={`flex shrink-0 items-center gap-1.5 rounded-md px-3 py-1.5 text-sm transition-colors ${
                  active
                    ? 'bg-blue-50 font-medium text-[#4775FE] dark:bg-blue-900/40 dark:text-blue-300'
                    : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-700'
                }`}
              >
                {item.icon}
                <span>{t(item.labelKey)}</span>
              </Link>
            );
          })}
        </nav>
        <div className="ml-auto flex shrink-0 items-center gap-2">
          {/* F-19：窄窗口下也要能搜索（此前 hidden sm:block 会把搜索框整个藏掉） */}
          <form onSubmit={submitSearch} className="relative block">
            <Search
              size={14}
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400"
            />
            <input
              className="input h-9 w-32 pl-8 sm:w-56"
              placeholder={t('search.placeholder')}
              aria-label={t('search.aria')}
              maxLength={200}
              value={searchKw}
              onChange={(e) => setSearchKw(e.target.value)}
            />
          </form>
          <Link
            to="/settings"
            title="设置"
            aria-label="设置"
            className={`rounded-md p-2 transition-colors ${
              pathname.startsWith('/settings')
                ? 'bg-blue-50 text-[#4775FE] dark:bg-blue-900/40 dark:text-blue-300'
                : 'text-slate-500 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-700'
            }`}
          >
            <SettingsIcon size={18} />
          </Link>
          <span className="hidden text-[11px] text-slate-400 md:inline">
            {version !== '' ? `v${version}` : ''}
          </span>
        </div>
      </header>
      <main
        id="main-content"
        tabIndex={-1}
        ref={mainRef}
        className="min-h-0 min-w-0 flex-1 overflow-auto outline-none"
      >
        {/* 页面级错误边界：单页崩溃只替换内容区，保留顶部导航以便用户离开。
            key=pathname 让切换路由时重置错误状态——否则类组件实例会一直停留在 fallback，
            用户点导航也无法真正离开错误页。
            注意：这里**不能**再拼 contentVersion，否则后台导入完成会卸载整个页面、
            丢失未保存的表单/笔记；数据刷新由 ContentVersionContext 通知各页面自行重拉。 */}
        <ErrorBoundary compact key={pathname}>
          <Outlet />
        </ErrorBoundary>
      </main>
    </div>
  );
}

export function App(): JSX.Element {
  // 乐观进入应用：数据库健康检查/个人数据缓存准备都在后台运行，不用整页挡住首页。
  const [boot, setBoot] = useState<Boot>({ state: 'healthy' });
  const [startup, setStartup] = useState<{ state: StartupState; detail?: string }>({
    state: 'preparing'
  });
  const [attempt, setAttempt] = useState(0);
  const [importState, setImportState] = useState<BackgroundImportState>({
    phase: 'idle',
    status: null
  });
  /** 内容包导入完成后递增，用于重挂当前路由，让页面重新拉取新题库。 */
  const [contentVersion, setContentVersion] = useState(0);
  /** 关闭前保存失败原因；主进程已把窗口最小化并保持运行，这里只做非模态提示。 */
  const [closeSaveError, setCloseSaveError] = useState<string | null>(null);
  const progress = useContentProgress();
  const importRunningRef = useRef(false);
  const lastStatusRef = useRef<RecoveryStatus | null>(null);
  /** 用户在恢复页点“重新检测”时，允许续跑上次被取消/中断的内置题库导入。 */
  const resumeBundledAfterRetryRef = useRef(false);

  /** 后台导入内置题库：不阻塞界面，右上角显示进度，完成后响铃并刷新当前页。 */
  const runBundledImport = useCallback(async (status: RecoveryStatus): Promise<void> => {
    if (importRunningRef.current) return;
    importRunningRef.current = true;
    lastStatusRef.current = status;
    setImportState({ phase: 'running', status });
    try {
      const res = await invoke('content:ensureBundled', {});
      // 多包（行测 + 申论）时接口返回 results；旧字段 result 只保留兼容。
      const results =
        res.results ??
        (res.result !== null && res.result !== undefined ? [res.result] : []);
      const failures = results.flatMap((item) => item.failures ?? []);
      if (failures.length > 0) {
        throw new Error(
          `有 ${failures.length} 道题导入失败：${failures.slice(0, 5).join('；')}${
            failures.length > 5 ? '…' : ''
          }`
        );
      }
      const cancelled = results.some((item) => item.cancelled === true);
      let total = results.length > 0 ? results.reduce((sum, item) => sum + item.total, 0) : 0;
      if (total === 0) total = status.bundledPack?.questionCount ?? 0;
      try {
        const after = await invoke('content:status', {});
        const packs = after.status.bundledPacks ?? [];
        if (packs.length > 0) {
          total = packs.reduce((sum, pack) => sum + pack.questionCount, 0);
        }
      } catch {
        // 状态查询失败不影响完成提示，保留 result.total
      }
      if (cancelled) {
        setImportState({ phase: 'cancelled', status, total });
      } else {
        setImportState({ phase: 'done', status, total });
      }
      setContentVersion((v) => v + 1);
      // 后台完成时窗口可能不在前台：系统提示音 + 页面内 toast 双重提醒。
      if (!cancelled) void invoke('app:beep', {}).catch(() => undefined);
    } catch (error) {
      setImportState({ phase: 'error', status, message: describeError(error) });
    } finally {
      importRunningRef.current = false;
    }
  }, []);

  // 启动门禁：只检查数据库是否可用；个人数据缓存初始化在后台完成。
  // 正常情况从不切换成全屏 loading；只有真的损坏才显示恢复页。
  useEffect(() => {
    let cancelled = false;

    const check = async (): Promise<void> => {
      let status: RecoveryStatus;
      try {
        // content:status 内部会等主进程的 dataReadyPromise；期间界面已可点击。
        const res = await invoke('content:status', {});
        if (cancelled) return;
        status = res.status;
      } catch (error) {
        if (!cancelled) {
          setStartup({ state: 'ready' });
          setBoot({ state: 'error', message: describeError(error) });
        }
        return;
      }

      if (!status.healthy) {
        if (!cancelled) {
          setStartup({ state: 'ready' });
          setBoot({ state: 'unhealthy', status });
        }
        return;
      }

      lastStatusRef.current = status;
      if (!cancelled) {
        setBoot({ state: 'healthy' });
        setStartup((prev) => (prev.state === 'failed' ? prev : { state: 'ready' }));
      }
      // 题库真源是源 JSON：数据库只是按需缓存。普通启动绝不自动导入内容包，
      // 也不再读取旧版 ui.autoImportBundled 偏好（旧值 '1' 不应继续触发导入）。
      // 只有恢复页“重新检测”这种显式恢复动作，才续跑被取消/中断的内置题库导入。
      if (!cancelled && resumeBundledAfterRetryRef.current && needsBundledImport(status)) {
        resumeBundledAfterRetryRef.current = false;
        void runBundledImport(status);
      } else {
        resumeBundledAfterRetryRef.current = false;
      }
    };

    void check();
    return () => {
      cancelled = true;
    };
  }, [attempt, runBundledImport]);

  // 主进程个人数据缓存初始化完成：右上角提示收起；失败时保留错误提示。
  useEffect(() => {
    const off = onEvent('app:dataReady', (payload) => {
      if (payload.action === 'failed' || payload.action === 'conflict') {
        setStartup({ state: 'failed', detail: payload.detail ?? '个人数据同步失败' });
      } else {
        setStartup({ state: 'ready' });
      }
      setContentVersion((v) => v + 1);
    });
    return off;
  }, []);

  // 关闭保存失败：主进程只最小化、不退出；恢复窗口后显示非模态提示，由用户决定重试或强制退出。
  useEffect(() => {
    const off = onEvent('app:closeSaveFailed', (payload) => {
      setCloseSaveError(payload.message);
    });
    return off;
  }, []);

  const retryCloseSave = useCallback(() => {
    // 先收起旧提示；若重试仍失败，主进程会再次发事件把横幅弹回来。
    setCloseSaveError(null);
    void invoke('app:closeRecovery', { action: 'retry' }).catch(() => undefined);
  }, []);

  const forceQuitWithoutSave = useCallback(() => {
    void invoke('app:closeRecovery', { action: 'forceQuit' }).catch(() => undefined);
  }, []);

  const retry = useCallback(() => {
    resumeBundledAfterRetryRef.current = true;
    setAttempt((n) => n + 1);
  }, []);
  // 非数据库问题或内置题库导入失败时，允许用户跳过门禁继续使用，避免被锁死。
  const enterAnyway = useCallback(() => setBoot({ state: 'healthy' }), []);
  const retryImport = useCallback(() => {
    const status = lastStatusRef.current;
    if (status !== null) void runBundledImport(status);
  }, [runBundledImport]);
  const dismissImport = useCallback(
    () => setImportState({ phase: 'idle', status: null }),
    []
  );

  if (boot.state === 'error') {
    return (
      <BootShell
        title="无法连接主进程"
        description="应用界面已加载，但无法与本地服务通信。请先重试；若问题持续，可以仍然进入应用排查。"
      >
        <div className="space-y-3">
          <p className="break-words rounded-md border border-red-200 bg-red-50 p-2 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
            错误详情：{boot.message}
          </p>
          <div className="flex flex-wrap gap-3">
            <button type="button" className="btn-primary" onClick={retry}>
              重试连接
            </button>
            <button type="button" className="btn-outline" onClick={enterAnyway}>
              仍要进入应用
            </button>
          </div>
        </div>
      </BootShell>
    );
  }

  if (boot.state === 'unhealthy') {
    return <RecoveryPage status={boot.status} onRetry={retry} />;
  }

  return (
    <HashRouter>
      <UserDataConflictBanner />
      {closeSaveError !== null && (
        <div
          role="alert"
          className="fixed inset-x-4 bottom-4 z-[100] mx-auto max-w-3xl rounded-lg border border-red-300 bg-white p-4 shadow-xl dark:border-red-800 dark:bg-slate-900"
        >
          <div className="font-semibold text-red-700 dark:text-red-300">
            个人数据保存失败，窗口已最小化
          </div>
          <p className="mt-1 break-words text-sm text-slate-600 dark:text-slate-300">
            {closeSaveError}
          </p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            应用不会自动退出。建议先排除磁盘/目录问题并重试保存；只有明确选择“不保存直接退出”才会丢弃本次未落盘的改动。
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button type="button" className="btn-primary" onClick={retryCloseSave}>
              重试保存并退出
            </button>
            <button type="button" className="btn-outline" onClick={forceQuitWithoutSave}>
              不保存直接退出
            </button>
            <button
              type="button"
              className="btn-outline"
              onClick={() => setCloseSaveError(null)}
            >
              继续使用
            </button>
          </div>
        </div>
      )}
      <ContentVersionContext.Provider value={contentVersion}>
        <Suspense fallback={<RouteFallback />}>
        <Routes>
          <Route element={<Layout />}>
            <Route path="/" element={<Navigate to="/home" replace />} />
            <Route path="/home" element={<HomePage />} />
            <Route path="/questions" element={<QuestionBankPage />} />
            <Route path="/catalog" element={<CatalogPage />} />
            <Route path="/papers" element={<PapersPage />} />
            <Route path="/source-library" element={<SourceLibraryPage />} />
            <Route path="/wrongbook" element={<WrongBookPage />} />
            <Route path="/history" element={<HistoryPage />} />
            <Route path="/compose" element={<ComposePage />} />
            <Route path="/drills" element={<DrillsPage />} />
            <Route path="/analysis" element={<AnalysisPage />} />
            <Route path="/notes" element={<NotesPage />} />
            <Route path="/essay/:questionId" element={<EssayPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            {/* 未知路径兜底：回首页（保留侧边导航），防止旧链接/手输 hash 白屏困住 */}
            <Route path="*" element={<Navigate to="/home" replace />} />
          </Route>
          {/* 练习页全屏布局（无侧边导航），粉笔式做题界面。
              单独加页面级错误边界：做题页异常时也能回首页/历史，而不是整窗替换。 */}
          <Route
            path="/practice/:sessionId"
            element={
              <ErrorBoundary showNav>
                <PracticePage />
              </ErrorBoundary>
            }
          />
        </Routes>
        </Suspense>
        <StartupStatus
          state={startup.state}
          detail={startup.detail}
          onDismiss={() => setStartup({ state: 'ready' })}
        />
        <BackgroundImportStatus
          state={importState}
          progress={progress}
          onRetry={retryImport}
          onDismiss={dismissImport}
        />
        <ConfirmHost />
      </ContentVersionContext.Provider>
    </HashRouter>
  );
}
