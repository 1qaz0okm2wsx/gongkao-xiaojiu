/**
 * routes/NotesPage.tsx — 我的笔记（按题卡片，无广告、无独立标题编辑页）。
 *
 * 每道题下方直接显示已写内容，输入后 3 秒自动保存；解析与笔记的顺序
 * 与粉笔解析页一致：答案解析 → 笔记。
 */
import { ReportTabs } from '@renderer/components/report/ReportTabs';
import { QuestionReviewList } from '@renderer/components/review/QuestionReviewList';

export function NotesPage(): JSX.Element {
  return (
    <div className="mx-auto max-w-5xl space-y-4 p-6">
      <ReportTabs active="notes" />
      <header>
        <h1 className="text-2xl font-bold">我的笔记</h1>
        <p className="mt-1 text-sm text-slate-500">
          按题目划分，每道题下方直接输入；停止输入 3 秒或离开页面时自动保存到桌面 gongkao-xiaojiu。
        </p>
      </header>
      <QuestionReviewList kind="note" />
    </div>
  );
}
