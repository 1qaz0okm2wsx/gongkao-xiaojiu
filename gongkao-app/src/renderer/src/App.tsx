/**
 * App.tsx — 路由与全局布局（提示词 2：routes/ 题库 / 练习 / 分析 / 笔记 / 设置）。
 */
import { useEffect, useRef } from 'react';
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
  FilePen,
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
import { HomePage } from '@renderer/routes/HomePage';
import { QuestionBankPage } from '@renderer/routes/QuestionBankPage';
import { CatalogPage } from '@renderer/routes/CatalogPage';
import { PapersPage } from '@renderer/routes/PapersPage';
import { HistoryPage } from '@renderer/routes/HistoryPage';
import { WrongBookPage } from '@renderer/routes/WrongBookPage';
import { PracticePage } from '@renderer/routes/PracticePage';
import { ComposePage } from '@renderer/routes/ComposePage';
import { AnalysisPage } from '@renderer/routes/AnalysisPage';
import { NotesPage } from '@renderer/routes/NotesPage';
import { EssayPage } from '@renderer/routes/EssayPage';
import { DrillsPage } from '@renderer/routes/DrillsPage';
import { SettingsPage } from '@renderer/routes/SettingsPage';

const NAV_ITEMS: Array<{ to: string; label: string; icon: JSX.Element }> = [
  { to: '/home', label: '首页', icon: <Home size={18} /> },
  { to: '/questions', label: '题库', icon: <BookOpen size={18} /> },
  { to: '/catalog', label: '考点目录', icon: <Target size={18} /> },
  { to: '/papers', label: '历年试卷', icon: <FileText size={18} /> },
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
          <FilePen size={22} className="text-blue-600" />
          <span className="whitespace-nowrap text-[15px] font-semibold">公考刷题工作台</span>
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
        <div className="px-4 py-3 text-xs text-slate-400">本地离线优先 · v0.1.0</div>
      </aside>
      <main ref={mainRef} className="min-w-0 flex-1 overflow-auto">
        <Outlet />
      </main>
    </div>
  );
}

export function App(): JSX.Element {
  return (
    <HashRouter>
      <Routes>
        <Route element={<Layout />}>
          <Route path="/" element={<Navigate to="/home" replace />} />
          <Route path="/home" element={<HomePage />} />
          <Route path="/questions" element={<QuestionBankPage />} />
          <Route path="/catalog" element={<CatalogPage />} />
          <Route path="/papers" element={<PapersPage />} />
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
