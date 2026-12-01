/**
 * components/bank/BankTabs.tsx — 「题库」一级页签：题目管理 + 地区题库。
 *
 * 用户要求「题库」和「地区题库」放在一起：两者本质都是题库数据入口，
 * 前者管理已入库题目，后者管理项目内地区源卷。合并为一组页签，避免两个平级菜单。
 */
import { Link } from 'react-router-dom';

export type BankTabKey = 'questions' | 'source';

const BANK_TABS: ReadonlyArray<{ key: BankTabKey; to: string; label: string }> = [
  { key: 'questions', to: '/questions', label: '题目管理' },
  { key: 'source', to: '/source-library', label: '地区题库' }
];

export function BankTabs({ active }: { active: BankTabKey }): JSX.Element {
  return (
    <nav
      aria-label="题库导航"
      className="flex shrink-0 flex-wrap items-center gap-1 border-b border-slate-200 bg-white px-4 py-2 dark:border-slate-700 dark:bg-slate-800"
    >
      {BANK_TABS.map((tab) => {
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
      <span className="ml-auto hidden text-xs text-slate-400 md:inline">
        已入库题目与地区源卷都在这里管理
      </span>
    </nav>
  );
}
