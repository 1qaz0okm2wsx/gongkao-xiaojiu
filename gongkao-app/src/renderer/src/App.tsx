/**
 * App.tsx — 路由与全局布局（提示词 2：routes/ 题库 / 练习 / 分析 / 笔记 / 设置）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  HashRouter,
  Navigate,
  NavLink,
  Outlet,
  Route,
  Routes,
  useLocation,
  useNavigate
} from 'react-router-dom';
import {
  BarChart3,
  BookOpen,
  Database,
  FileText,
  Home,
  LayoutList,
  NotebookPen,
  Settings as SettingsIcon,
  Sparkles,
  Target,
  AlertCircle
} from 'lucide-react';
import { useSettingsStore } from '@renderer/stores/settingsStore';
import { invoke } from '@renderer/lib/ipc';
import { useContentProgress } from '@renderer/lib/useContentProgress';
import { ErrorBoundary } from '@renderer/components/ErrorBoundary';
import { ContentProgressBar } from '@renderer/components/content/ContentProgressBar';
import { RecoveryPage } from '@renderer/routes/RecoveryPage';
import { HomePage } from '@renderer/routes/HomePage';
import { QuestionBankPage } from '@renderer/routes/QuestionBankPage';
import { CatalogPage } from '@renderer/routes/CatalogPage';
import { PapersPage } from '@renderer/routes/PapersPage';
import { SourceLibraryPage } from '@renderer/routes/SourceLibraryPage';
import { HistoryPage } from '@renderer/routes/HistoryPage';
import { WrongBookPage } from '@renderer/routes/WrongBookPage';
import { PracticePage } from '@renderer/routes/PracticePage';
import { ComposePage } from '@renderer/routes/ComposePage';
import { AnalysisPage } from '@renderer/routes/AnalysisPage';
import { NotesPage } from '@renderer/routes/NotesPage';
import { EssayPage } from '@renderer/routes/EssayPage';
import { DrillsPage } from '@renderer/routes/DrillsPage';
import { SettingsPage } from '@renderer/routes/SettingsPage';
import type { ContentProgress, RecoveryStatus } from '@shared/types';

/**
 * 启动门禁状态：
 * - checking：正在向主进程查询数据库健康状态
 * - importing：数据库健康，但内置内容包尚未导入（首次启动）
 * - importError：内置题库导入失败（可重试或跳过，不锁死用户）
 * - healthy：可以进入应用
 * - unhealthy：数据库不可用，渲染全屏恢复页（不加载 Layout / settingsStore）
 * - error：无法连接主进程（非数据库问题，可重试或仍要进入）
 */
type Boot =
  | { state: 'checking' }
  | { state: 'importing'; status: RecoveryStatus }
  | { state: 'importError'; status: RecoveryStatus; message: string }
  | { state: 'healthy' }
  | { state: 'unhealthy'; status: RecoveryStatus }
  | { state: 'error'; message: string };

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

const NAV_ITEMS: Array<{ to: string; label: string; icon: JSX.Element }> = [
  { to: '/home', label: '首页', icon: <Home size={18} /> },
  { to: '/questions', label: '题库', icon: <BookOpen size={18} /> },
  { to: '/catalog', label: '考点目录', icon: <Target size={18} /> },
  { to: '/papers', label: '历年试卷', icon: <FileText size={18} /> },
  { to: '/source-library', label: '地区题库', icon: <Database size={18} /> },
  { to: '/wrongbook', label: '错题本', icon: <AlertCircle size={18} /> },
  { to: '/compose', label: '组卷练习', icon: <LayoutList size={18} /> },
  { to: '/drills', label: '专题练习', icon: <Sparkles size={18} /> },
  { to: '/analysis', label: '分析诊断', icon: <BarChart3 size={18} /> },
  { to: '/notes', label: '笔记', icon: <NotebookPen size={18} /> },
  { to: '/settings', label: '设置', icon: <SettingsIcon size={18} /> }
];

function Layout(): JSX.Element {
  const load = useSettingsStore((s) => s.load);
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const mainRef = useRef<HTMLElement>(null);
  // 版本号必须来自主进程 app.getVersion()，避免像之前那样在界面里硬编码后忘记随 package.json 更新
  const [version, setVersion] = useState('');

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

  return (
    <div className="flex h-full">
      <aside className="flex w-44 shrink-0 flex-col border-r border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-800">
        <button
          type="button"
          onClick={() => navigate('/home')}
          className="flex items-center gap-2 px-4 py-4 text-left"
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
        <nav className="flex-1 space-y-1 px-2 py-2">
          {NAV_ITEMS.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              className={({ isActive }) =>
                `flex items-center gap-2 rounded-md px-3 py-2 text-sm ${
                  isActive
                    ? 'bg-blue-50 font-medium text-blue-700 dark:bg-blue-900/40 dark:text-blue-300'
                    : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-700'
                }`
              }
            >
              {item.icon}
              <span>{item.label}</span>
            </NavLink>
          ))}
        </nav>
        <div className="px-4 py-3 text-xs text-slate-400">
          本地离线优先{version !== '' ? ` · v${version}` : ''}
        </div>
      </aside>
      <main ref={mainRef} className="min-w-0 flex-1 overflow-auto">
        {/* 页面级错误边界：单页崩溃只替换内容区，保留侧边栏以便用户导航离开。
            key=pathname 让切换路由时重置错误状态——否则类组件实例会一直停留在 fallback，
            用户点侧边栏也无法真正离开错误页。 */}
        <ErrorBoundary compact key={pathname}>
          <Outlet />
        </ErrorBoundary>
      </main>
    </div>
  );
}

export function App(): JSX.Element {
  const [boot, setBoot] = useState<Boot>({ state: 'checking' });
  const [attempt, setAttempt] = useState(0);
  const progress = useContentProgress();

  // 启动门禁：在加载 Layout / settingsStore 前检查数据库，避免损坏库导致整页崩溃白屏。
  useEffect(() => {
    let cancelled = false;

    const check = async (): Promise<void> => {
      setBoot({ state: 'checking' });

      let status: RecoveryStatus;
      try {
        const res = await invoke('content:status', {});
        if (cancelled) return;
        status = res.status;
      } catch (error) {
        if (!cancelled) setBoot({ state: 'error', message: describeError(error) });
        return;
      }

      if (!status.healthy) {
        if (!cancelled) setBoot({ state: 'unhealthy', status });
        return;
      }

      // 首次启动（或内置包升级）先导入题库，保证进入应用后题库非空，并让用户看到进度。
      if (!needsBundledImport(status)) {
        if (!cancelled) setBoot({ state: 'healthy' });
        return;
      }

      setBoot({ state: 'importing', status });
      try {
        const res = await invoke('content:ensureBundled', {});
        const failures = res.result?.failures ?? [];
        if (failures.length > 0) {
          throw new Error(
            `有 ${failures.length} 道题导入失败：${failures.slice(0, 5).join('；')}${
              failures.length > 5 ? '…' : ''
            }`
          );
        }
      } catch (error) {
        if (!cancelled) {
          setBoot({ state: 'importError', status, message: describeError(error) });
        }
        return;
      }
      if (cancelled) return;

      try {
        const after = await invoke('content:status', {});
        if (cancelled) return;
        if (after.status.healthy) {
          setBoot({ state: 'healthy' });
        } else {
          setBoot({ state: 'unhealthy', status: after.status });
        }
      } catch (error) {
        if (!cancelled) {
          setBoot({ state: 'importError', status, message: describeError(error) });
        }
      }
    };

    void check();
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  // 非数据库问题或内置题库导入失败时，允许用户跳过门禁继续使用，避免被锁死。
  const enterAnyway = useCallback(() => setBoot({ state: 'healthy' }), []);

  if (boot.state === 'checking') {
    return (
      <BootShell
        title="正在检查数据库…"
        description="请稍候，应用正在校验本地数据库是否可用。"
      >
        <div className="mx-auto h-1.5 w-40 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-700">
          <div className="h-full w-1/2 animate-pulse rounded-full bg-[#4775FE]" />
        </div>
      </BootShell>
    );
  }

  if (boot.state === 'importing') {
    const pack = boot.status.bundledPack;
    const fallbackProgress: ContentProgress = {
      stage: 'import',
      percent: 0,
      message: '正在准备导入内置题库…'
    };
    // 重试时忽略上一次遗留的 done/error 进度，等本次事件到达后再更新。
    const displayProgress =
      progress !== null && progress.stage !== 'done' && progress.stage !== 'error'
        ? progress
        : fallbackProgress;
    return (
      <BootShell
        title="正在导入内置题库…"
        description={
          pack !== null
            ? `首次启动需要先准备题库：${pack.name}（v${pack.version}，${pack.questionCount} 题）。导入完成后将自动进入应用。`
            : '导入完成后将自动进入应用。'
        }
      >
        <ContentProgressBar progress={displayProgress} />
        <p className="mt-2 text-xs text-slate-400">
          请保持应用开启。内置题库只包含题目，不会上传任何本地数据。
        </p>
      </BootShell>
    );
  }

  if (boot.state === 'importError') {
    return (
      <BootShell
        title="内置题库导入未完成"
        description="本次导入失败，应用仍可继续使用。你可以重试，或跳过导入稍后在设置页导入。"
      >
        <div className="space-y-3">
          <p className="break-words rounded-md border border-red-200 bg-red-50 p-2 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
            导入失败：{boot.message}
          </p>
          <div className="flex flex-wrap gap-3">
            <button type="button" className="btn-primary" onClick={retry}>
              重试导入
            </button>
            <button type="button" className="btn-outline" onClick={enterAnyway}>
              跳过导入继续使用
            </button>
          </div>
        </div>
      </BootShell>
    );
  }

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
        {/* 练习页全屏布局（无侧边导航），粉笔式做题界面 */}
        <Route path="/practice/:sessionId" element={<PracticePage />} />
      </Routes>
    </HashRouter>
  );
}
