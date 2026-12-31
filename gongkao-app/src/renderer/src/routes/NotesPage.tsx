/**
 * routes/NotesPage.tsx — 我的笔记（按题卡片，无广告、无独立标题编辑页）。
 *
 * 每道题下方直接显示已写内容，输入后 3 秒自动保存；解析与笔记的顺序
 * 与粉笔解析页一致：答案解析 → 笔记。
 * 右上角提供「导出全部笔记（ZIP）」入口（F-1：notes:exportAll 原先无渲染层调用）。
 * F-15：按规格补「时间」筛选（全部 / 最近 7 天 / 最近 30 天 / 自定义区间），模块与关键词在列表组件内。
 */
import { useMemo, useState } from 'react';
import { Download } from 'lucide-react';
import { invoke } from '@renderer/lib/ipc';
import { DAY_MS, parseLocalDate } from '@renderer/lib/goalProgress';
import { ReportTabs } from '@renderer/components/report/ReportTabs';
import { QuestionReviewList } from '@renderer/components/review/QuestionReviewList';

type TimeRange = 'all' | '7d' | '30d' | 'custom';

const PRESET_TIME_RANGES: ReadonlyArray<{ value: Exclude<TimeRange, 'custom'>; label: string }> = [
  { value: 'all', label: '全部' },
  { value: '7d', label: '最近7天' },
  { value: '30d', label: '最近30天' }
];

export function NotesPage(): JSX.Element {
  const [exporting, setExporting] = useState(false);
  const [exportMessage, setExportMessage] = useState<string | null>(null);
  const [timeRange, setTimeRange] = useState<TimeRange>('all');
  const [customStart, setCustomStart] = useState('');
  const [customEnd, setCustomEnd] = useState('');

  const bounds = useMemo((): { sinceMs: number | undefined; untilMs: number | undefined } | null => {
    if (timeRange === '7d') return { sinceMs: Date.now() - 7 * DAY_MS, untilMs: undefined };
    if (timeRange === '30d') return { sinceMs: Date.now() - 30 * DAY_MS, untilMs: undefined };
    if (timeRange !== 'custom') return { sinceMs: undefined, untilMs: undefined };
    const start = parseLocalDate(customStart);
    const end = parseLocalDate(customEnd);
    if (start === null || end === null || start > end) return null;
    return { sinceMs: start, untilMs: end + DAY_MS - 1 };
  }, [timeRange, customStart, customEnd]);

  const customInvalid = timeRange === 'custom' && bounds === null;

  const exportAll = async (): Promise<void> => {
    if (exporting) return;
    setExporting(true);
    setExportMessage(null);
    try {
      const res = await invoke('notes:exportAll', {});
      setExportMessage(
        res.savedPath === null
          ? '已取消导出（未选择保存位置）。'
          : `已导出 ${res.count} 篇笔记到：${res.savedPath}`
      );
    } catch (error) {
      setExportMessage(`导出失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="mx-auto max-w-5xl space-y-4 p-6">
      <ReportTabs active="notes" />
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">我的笔记</h1>
          <p className="mt-1 text-sm text-slate-500">
            按题目划分，每道题下方直接输入；停止输入 3 秒或离开页面时自动保存到桌面 gongkao-xiaojiu。
          </p>
        </div>
        <button
          type="button"
          className="btn-outline shrink-0"
          disabled={exporting}
          onClick={() => void exportAll()}
        >
          <Download size={14} /> {exporting ? '正在导出…' : '导出全部笔记（ZIP）'}
        </button>
      </header>
      {exportMessage !== null && (
        <p role="status" className="break-all text-xs text-slate-500 dark:text-slate-400">
          {exportMessage}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
        <span className="text-xs text-slate-400">笔记更新时间</span>
        <div className="flex flex-wrap gap-1.5">
          {PRESET_TIME_RANGES.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              className={`chip ${
                timeRange === value
                  ? 'border-blue-500 text-blue-600 dark:border-blue-400 dark:text-blue-300'
                  : 'border-slate-300 text-slate-600 dark:border-slate-600 dark:text-slate-300'
              }`}
              aria-pressed={timeRange === value}
              onClick={() => setTimeRange(value)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <input
            type="date"
            className="input px-2 py-1 text-xs"
            aria-label="开始日期"
            value={customStart}
            max={customEnd === '' ? undefined : customEnd}
            onChange={(e) => {
              setCustomStart(e.target.value);
              setTimeRange('custom');
            }}
          />
          <span className="text-xs text-slate-400">至</span>
          <input
            type="date"
            className="input px-2 py-1 text-xs"
            aria-label="结束日期"
            value={customEnd}
            min={customStart === '' ? undefined : customStart}
            onChange={(e) => {
              setCustomEnd(e.target.value);
              setTimeRange('custom');
            }}
          />
          <button
            type="button"
            className={`chip ${
              timeRange === 'custom'
                ? 'border-blue-500 text-blue-600 dark:border-blue-400 dark:text-blue-300'
                : 'border-slate-300 text-slate-600 dark:border-slate-600 dark:text-slate-300'
            }`}
            aria-pressed={timeRange === 'custom'}
            onClick={() => setTimeRange('custom')}
          >
            应用
          </button>
          {(customStart !== '' || customEnd !== '' || timeRange === 'custom') && (
            <button
              type="button"
              className="chip border-slate-300 text-slate-600 dark:border-slate-600 dark:text-slate-300"
              onClick={() => {
                setCustomStart('');
                setCustomEnd('');
                setTimeRange('all');
              }}
            >
              清除日期
            </button>
          )}
        </div>
      </div>

      {customInvalid && (
        <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-300">
          请选择完整的开始日期和结束日期，且开始日期不能晚于结束日期。
        </div>
      )}

      {bounds === null ? null : (
        <QuestionReviewList kind="note" sinceMs={bounds.sinceMs} untilMs={bounds.untilMs} />
      )}
    </div>
  );
}
