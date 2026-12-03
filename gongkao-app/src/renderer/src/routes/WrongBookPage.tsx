/**
 * routes/WrongBookPage.tsx — 我的错题 / 我的收藏（按题卡片，无广告）。
 *
 * 与「我的笔记」共用同一个题目卡片：题干 → 选项 → 正确答案 → 解析 → 笔记输入。
 * 错题/收藏状态仍由做题页自动维护；这里负责浏览、按录入时间筛选与轻量重练。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ReportTabs } from '@renderer/components/report/ReportTabs';
import { QuestionReviewList } from '@renderer/components/review/QuestionReviewList';
import { invoke } from '@renderer/lib/ipc';
import { SCOPE_ORDERS, SCOPE_ORDER_LABELS } from '@shared/constants';
import type { KnowledgeKind, ScopeOrder } from '@shared/types';

const WRONGBOOK_PREFS_KEY = 'ui.wrongbook.filters';

interface WrongBookPrefs {
  timeRange: TimeRange;
  customStart: string;
  customEnd: string;
  order: ScopeOrder;
  wrongAutoRemove: boolean;
}

function parsePrefs(value: string | null): Partial<WrongBookPrefs> {
  if (value === null) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== 'object' || parsed === null) return {};
    const obj = parsed as Record<string, unknown>;
    const prefs: Partial<WrongBookPrefs> = {};
    if (
      obj['timeRange'] === 'all' ||
      obj['timeRange'] === '7d' ||
      obj['timeRange'] === '30d' ||
      obj['timeRange'] === 'custom'
    ) {
      prefs.timeRange = obj['timeRange'];
    }
    if (typeof obj['customStart'] === 'string') prefs.customStart = obj['customStart'];
    if (typeof obj['customEnd'] === 'string') prefs.customEnd = obj['customEnd'];
    if (
      typeof obj['order'] === 'string' &&
      (SCOPE_ORDERS as readonly string[]).includes(obj['order'])
    ) {
      prefs.order = obj['order'] as ScopeOrder;
    }
    if (typeof obj['wrongAutoRemove'] === 'boolean') {
      prefs.wrongAutoRemove = obj['wrongAutoRemove'];
    }
    return prefs;
  } catch {
    return {};
  }
}

function isKind(value: string | null): value is KnowledgeKind {
  return value === 'wrong' || value === 'favorite' || value === 'note';
}

const DAY_MS = 86_400_000;
type TimeRange = 'all' | '7d' | '30d' | 'custom';

const PRESET_TIME_RANGES: ReadonlyArray<{ value: Exclude<TimeRange, 'custom'>; label: string }> = [
  { value: 'all', label: '全部' },
  { value: '7d', label: '最近7天' },
  { value: '30d', label: '最近30天' }
];

const HINTS: Record<KnowledgeKind, string> = {
  wrong: '做题时答错的题会自动收进来；重新做对一次就自动移出。',
  favorite: '做题页点星标收藏的题会出现在这里，按题目展示答案、解析和笔记。',
  note: '写过笔记的题会出现在这里；解析下方可直接输入，3 秒自动保存到桌面个人数据。'
};

function parseLocalDate(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    return null;
  }
  return date.getTime();
}

export function WrongBookPage(): JSX.Element {
  const [searchParams] = useSearchParams();
  const rawTab = searchParams.get('tab');
  const kind: KnowledgeKind = isKind(rawTab) ? rawTab : 'wrong';
  const active = kind === 'favorite' ? 'favorite' : kind === 'note' ? 'notes' : 'wrong';

  const [timeRange, setTimeRange] = useState<TimeRange>('all');
  const [customStart, setCustomStart] = useState('');
  const [customEnd, setCustomEnd] = useState('');
  const [order, setOrder] = useState<ScopeOrder>('module');
  const [wrongAutoRemove, setWrongAutoRemove] = useState(true);
  const prefsLoaded = useRef(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await invoke('settings:get', { key: WRONGBOOK_PREFS_KEY });
        if (cancelled) return;
        const prefs = parsePrefs(res.value);
        if (prefs.timeRange !== undefined) setTimeRange(prefs.timeRange);
        if (prefs.customStart !== undefined) setCustomStart(prefs.customStart);
        if (prefs.customEnd !== undefined) setCustomEnd(prefs.customEnd);
        if (prefs.order !== undefined) setOrder(prefs.order);
        if (prefs.wrongAutoRemove !== undefined) setWrongAutoRemove(prefs.wrongAutoRemove);
      } catch {
        // 读取失败使用默认筛选，不影响错题浏览
      } finally {
        if (!cancelled) prefsLoaded.current = true;
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!prefsLoaded.current) return;
    const timer = window.setTimeout(() => {
      const prefs: WrongBookPrefs = {
        timeRange,
        customStart,
        customEnd,
        order,
        wrongAutoRemove
      };
      void invoke('settings:set', {
        key: WRONGBOOK_PREFS_KEY,
        value: JSON.stringify(prefs)
      }).catch((error: unknown) => {
        console.warn('[wrongbook] 保存筛选偏好失败:', error);
      });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [timeRange, customStart, customEnd, order, wrongAutoRemove]);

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

  return (
    <div className="mx-auto max-w-5xl space-y-4 p-6">
      <ReportTabs active={active} />
      <header>
        <h1 className="text-2xl font-bold">
          {kind === 'favorite' ? '我的收藏' : kind === 'note' ? '我的笔记' : '我的错题'}
        </h1>
        <p className="mt-1 text-sm text-slate-500">{HINTS[kind]}</p>
      </header>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
        <span className="text-xs text-slate-400">录入时间</span>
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
        {kind === 'wrong' && (
          <>
            <span className="text-xs text-slate-400">排序</span>
            <div className="flex flex-wrap gap-1.5">
              {SCOPE_ORDERS.map((value) => (
                <button
                  key={value}
                  type="button"
                  className={`chip ${
                    order === value
                      ? 'border-blue-500 text-blue-600 dark:border-blue-400 dark:text-blue-300'
                      : 'border-slate-300 text-slate-600 dark:border-slate-600 dark:text-slate-300'
                  }`}
                  aria-pressed={order === value}
                  onClick={() => setOrder(value)}
                >
                  {SCOPE_ORDER_LABELS[value]}
                </button>
              ))}
            </div>
            <label className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
              <input
                type="checkbox"
                className="h-3.5 w-3.5"
                checked={wrongAutoRemove}
                onChange={(e) => setWrongAutoRemove(e.target.checked)}
              />
              订正正确后自动移出
            </label>
          </>
        )}
      </div>

      {customInvalid && (
        <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-300">
          请选择完整的开始日期和结束日期，且开始日期不能晚于结束日期。
        </div>
      )}

      {bounds === null ? null : (
        <QuestionReviewList
          kind={kind}
          sinceMs={bounds.sinceMs}
          untilMs={bounds.untilMs}
          order={kind === 'wrong' ? order : undefined}
          wrongAutoRemove={kind === 'wrong' ? wrongAutoRemove : undefined}
        />
      )}
    </div>
  );
}
