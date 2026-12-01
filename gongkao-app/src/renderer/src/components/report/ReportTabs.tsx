/**
 * components/report/ReportTabs.tsx — 学习报告一级页签（对标粉笔「练习历史 / 用户报告 /
 * 我的错题 / 我的笔记 / 我的收藏」）。
 *
 * 桌面端不再用左侧栏堆叠入口：这些页面共用同一排页签，任意页面都能一键切换，
 * 与首页右栏的「练习历史 + 预测分/错题/笔记/收藏」入口保持一致。
 */
import { Link } from 'react-router-dom';

export type ReportTabKey = 'history' | 'report' | 'wrong' | 'notes' | 'favorite';

const REPORT_TABS: ReadonlyArray<{ key: ReportTabKey; to: string; label: string }> = [
  { key: 'history', to: '/history', label: '练习历史' },
  { key: 'report', to: '/analysis', label: '用户报告' },
  { key: 'wrong', to: '/wrongbook', label: '我的错题' },
  { key: 'notes', to: '/notes', label: '我的笔记' },
  { key: 'favorite', to: '/wrongbook?tab=favorite', label: '我的收藏' }
];

export function ReportTabs({ active }: { active: ReportTabKey }): JSX.Element {
  return (
    <nav
      aria-label="学习报告导航"
      className="flex flex-wrap items-center gap-1 border-b border-slate-200 pb-2 dark:border-slate-700"
    >
      {REPORT_TABS.map((tab) => {
        const isActive = tab.key === active;
        return (
          <Link
            key={tab.key}
            to={tab.to}
            aria-current={isActive ? 'page' : undefined}
            className={`rounded-md px-4 py-1.5 text-sm transition-colors ${
              isActive
                ? 'bg-[#4775FE] font-medium text-white'
                : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-700'
            }`}
          >
            {tab.label}
          </Link>
        );
      })}
      <span className="ml-auto hidden text-xs text-slate-400 sm:inline">本机离线数据</span>
    </nav>
  );
}
