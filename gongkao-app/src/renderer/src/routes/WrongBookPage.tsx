/**
 * routes/WrongBookPage.tsx — 错题本（对标粉笔「我的错题 / 我的收藏 / 我的笔记」知识树）。
 *
 * 三个页签共用一棵知识点树：名称 | N 道 | 开始练习。统计与开练走同一条口径 SQL，
 * 「看到几道就练几道」；错题按每题最近一次作答判定，订正答对后自动移出。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { KnowledgeTree, type KnowledgePracticeTarget } from '@renderer/components/catalog/KnowledgeTree';
import { invoke } from '@renderer/lib/ipc';
import { SCOPE_ORDERS, SCOPE_ORDER_LABELS } from '@shared/constants';
import {
  KNOWLEDGE_KIND_LABELS,
  type KnowledgeCountRow,
  type KnowledgeKind,
  type ScopeOrder
} from '@shared/types';

const TABS: ReadonlyArray<{ kind: KnowledgeKind; hint: string }> = [
  {
    kind: 'wrong',
    hint: '做题时答错的题会自动收进来；重新做对一次就自动移出。适合考前按知识点逐个清零。'
  },
  {
    kind: 'favorite',
    hint: '做题页点星标收藏的题，按知识点归档，可整模块或单个知识点重练。'
  },
  {
    kind: 'note',
    hint: '写过笔记的题。重练时配合解析面板里的笔记，复盘更顺。'
  }
];

const HINTS: Record<KnowledgeKind, string> = {
  wrong: '还没有错题，保持住！做题时答错的题会自动出现在这里。',
  favorite: '还没有收藏。做题页点题目右上角的星标即可收藏。',
  note: '还没有带笔记的题。提交答案后，在解析面板点「添加笔记」。'
};

function isKind(value: string | null): value is KnowledgeKind {
  return value === 'wrong' || value === 'favorite' || value === 'note';
}

const DAY_MS = 86_400_000;
/** 录入时间筛选：预设区间 + 自定义日期范围 */
type TimeRange = 'all' | '7d' | '30d' | 'custom';
type PresetTimeRange = Exclude<TimeRange, 'custom'>;
/** 错题本筛选偏好持久化键（走 settings 白名单允许的 ui.* 前缀） */
const PREFS_KEY = 'ui.wrongbook.filters';
/** 错题本出题顺序偏好（仅影响「开始练习」，不影响知识点计数） */
const ORDER_KEY = 'ui.wrongbook.order';

const PRESET_TIME_RANGES: ReadonlyArray<{ value: PresetTimeRange; label: string }> = [
  { value: 'all', label: '全部' },
  { value: '7d', label: '最近7天' },
  { value: '30d', label: '最近30天' }
];

interface TimeBounds {
  sinceMs: number | undefined;
  untilMs: number | undefined;
}

interface LocalDateParts {
  year: number;
  month: number;
  day: number;
}

/**
 * 解析 YYYY-MM-DD 为本地日期（不经过 Date 的 UTC 字符串解析）。
 * 非法格式或日历上不存在的日期（如 2026-02-31）返回 null。
 */
function parseLocalDate(value: string): LocalDateParts | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) return null;
  const yearStr = match[1];
  const monthStr = match[2];
  const dayStr = match[3];
  if (yearStr === undefined || monthStr === undefined || dayStr === undefined) return null;
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    return null;
  }
  return { year, month, day };
}

function isValidDateString(value: string): boolean {
  return parseLocalDate(value) !== null;
}

/** 开始日 00:00:00.000（本地时区） */
function startOfDayMs(parts: LocalDateParts): number {
  return new Date(parts.year, parts.month - 1, parts.day, 0, 0, 0, 0).getTime();
}

/** 结束日 23:59:59.999（本地时区），保证包含结束当天 */
function endOfDayMs(parts: LocalDateParts): number {
  return new Date(parts.year, parts.month - 1, parts.day, 23, 59, 59, 999).getTime();
}

/**
 * 统一计算统计与开练共用的时间边界。
 * custom 模式日期不完整或开始晚于结束时返回 null（调用方据此不发起请求）。
 */
function computeBounds(range: TimeRange, customStart: string, customEnd: string): TimeBounds | null {
  if (range === '7d') return { sinceMs: Date.now() - 7 * DAY_MS, untilMs: undefined };
  if (range === '30d') return { sinceMs: Date.now() - 30 * DAY_MS, untilMs: undefined };
  if (range !== 'custom') return { sinceMs: undefined, untilMs: undefined };
  const start = parseLocalDate(customStart);
  const end = parseLocalDate(customEnd);
  // 两个日期均为合法 YYYY-MM-DD 时，字符串比较即日期先后比较
  if (start === null || end === null || customStart > customEnd) return null;
  return { sinceMs: startOfDayMs(start), untilMs: endOfDayMs(end) };
}

function isScopeOrder(value: unknown): value is ScopeOrder {
  return typeof value === 'string' && (SCOPE_ORDERS as readonly string[]).includes(value);
}

function readOrder(value: string | null): ScopeOrder | null {
  if (value === null) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return isScopeOrder(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

interface WrongBookPrefs {
  timeRange: TimeRange;
  wrongAutoRemove: boolean;
  customStart: string;
  customEnd: string;
}

function readPrefs(value: string | null): WrongBookPrefs | null {
  if (value === null) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const v = parsed as Record<string, unknown>;
    const rawRange = v['timeRange'];
    const rawStart = v['customStart'];
    const rawEnd = v['customEnd'];
    // 日期格式非法（含日历上不存在的日期）一律丢弃
    const customStart = typeof rawStart === 'string' && isValidDateString(rawStart) ? rawStart : '';
    const customEnd = typeof rawEnd === 'string' && isValidDateString(rawEnd) ? rawEnd : '';
    let timeRange: TimeRange = 'all';
    if (rawRange === '7d' || rawRange === '30d') {
      timeRange = rawRange;
    } else if (rawRange === 'custom') {
      // custom 需要两个合法日期且开始不晚于结束，否则回退「全部」
      timeRange =
        customStart !== '' && customEnd !== '' && customStart <= customEnd ? 'custom' : 'all';
    }
    return {
      timeRange,
      wrongAutoRemove: v['wrongAutoRemove'] !== false,
      customStart,
      customEnd
    };
  } catch {
    return null;
  }
}

export function WrongBookPage(): JSX.Element {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const initial = searchParams.get('tab');
  const [kind, setKind] = useState<KnowledgeKind>(isKind(initial) ? initial : 'wrong');
  const [rows, setRows] = useState<KnowledgeCountRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // 粉笔错题页筛选行：录入时间范围 + 「订正正确自动移除错题」开关（本地偏好持久化）
  const [timeRange, setTimeRange] = useState<TimeRange>('all');
  const [customStart, setCustomStart] = useState('');
  const [customEnd, setCustomEnd] = useState('');
  const [wrongAutoRemove, setWrongAutoRemove] = useState(true);
  const [prefsLoaded, setPrefsLoaded] = useState(false);
  // 请求序号：筛选快速切换时丢弃过期响应
  const requestSeqRef = useRef(0);
  // 出题顺序（仅错题页签展示；只影响开始练习，不影响上方知识点计数）
  const [order, setOrder] = useState<ScopeOrder>('module');
  const [orderLoaded, setOrderLoaded] = useState(false);
  // 开练进行中：禁用入口防重复点击
  const [busy, setBusy] = useState(false);

  // 统计与开练共用的时间边界；custom 日期非法时为 null（不发起请求，保留上一次有效范围）
  const bounds = useMemo(
    () => computeBounds(timeRange, customStart, customEnd),
    [timeRange, customStart, customEnd]
  );
  const rangeError =
    timeRange === 'custom' && bounds === null
      ? !isValidDateString(customStart) || !isValidDateString(customEnd)
        ? '请选择完整的开始日期和结束日期（YYYY-MM-DD）。'
        : '开始日期不能晚于结束日期，请调整后再查看统计或开始练习。'
      : null;

  // 载入筛选偏好（StrictMode 下 cancel 标志防竞态覆盖用户操作）
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await invoke('settings:get', { key: PREFS_KEY });
        const prefs = readPrefs(res.value);
        if (!cancelled && prefs !== null) {
          setTimeRange(prefs.timeRange);
          setWrongAutoRemove(prefs.wrongAutoRemove);
          setCustomStart(prefs.customStart);
          setCustomEnd(prefs.customEnd);
        }
      } catch {
        // 偏好读取失败不影响功能，用默认值
      } finally {
        if (!cancelled) setPrefsLoaded(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // 保存筛选偏好（用户改动时；初值未载入前不写，避免覆盖已存偏好）
  useEffect(() => {
    if (!prefsLoaded) return;
    void invoke('settings:set', {
      key: PREFS_KEY,
      value: JSON.stringify({
        timeRange,
        wrongAutoRemove,
        customStart,
        customEnd
      } satisfies WrongBookPrefs)
    }).catch(() => undefined);
  }, [prefsLoaded, timeRange, wrongAutoRemove, customStart, customEnd]);

  // 载入出题顺序偏好（独立于时间/自动移除筛选）
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await invoke('settings:get', { key: ORDER_KEY });
        const stored = readOrder(res.value);
        if (!cancelled && stored !== null) setOrder(stored);
      } catch {
        // 偏好读取失败不影响功能，用默认「按模块」
      } finally {
        if (!cancelled) setOrderLoaded(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // 保存出题顺序偏好（StrictMode 下初值未载入前不写）
  useEffect(() => {
    if (!orderLoaded) return;
    void invoke('settings:set', {
      key: ORDER_KEY,
      value: JSON.stringify(order)
    }).catch(() => undefined);
  }, [orderLoaded, order]);

  const load = useCallback(
    async (k: KnowledgeKind): Promise<void> => {
      // custom 日期不完整/倒置：不发起统计，保留上一次有效范围的结果
      if (bounds === null) return;
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;
      setLoading(true);
      try {
        const res = await invoke('analytics:knowledgeCounts', {
          kind: k,
          sinceMs: bounds.sinceMs,
          untilMs: bounds.untilMs,
          wrongAutoRemove
        });
        // 过期响应（筛选已再次变化）直接丢弃
        if (seq !== requestSeqRef.current) return;
        setRows(res.rows);
        setError(null);
      } catch (e) {
        if (seq === requestSeqRef.current) {
          setError(e instanceof Error ? e.message : String(e));
        }
      } finally {
        if (seq === requestSeqRef.current) setLoading(false);
      }
    },
    [bounds, wrongAutoRemove]
  );

  useEffect(() => {
    void load(kind);
  }, [kind, load]);

  /** 预设时间 chips：切换即生效（自定义日期保留在输入框中，方便再切回） */
  const choosePresetRange = (value: PresetTimeRange): void => {
    setTimeRange(value);
  };

  /** 「应用」：用当前自定义日期范围查询 */
  const applyCustomRange = (): void => {
    setTimeRange('custom');
  };

  /** 「清除日期」：清空两端日期并恢复「全部」 */
  const clearCustomRange = (): void => {
    setCustomStart('');
    setCustomEnd('');
    setTimeRange('all');
  };

  // 选择任一端日期即进入 custom 模式（两端齐全后才真正发请求）
  const changeCustomStart = (value: string): void => {
    setCustomStart(value);
    setTimeRange('custom');
  };

  const changeCustomEnd = (value: string): void => {
    setCustomEnd(value);
    setTimeRange('custom');
  };

  const switchTab = (k: KnowledgeKind): void => {
    setKind(k);
    setSearchParams({ tab: k }, { replace: true });
  };

  const start = async (target: KnowledgePracticeTarget): Promise<void> => {
    if (busy || bounds === null) return;
    setError(null);
    setBusy(true);
    try {
      const res = await invoke('session:startByScope', {
        kind,
        module: target.module,
        subModule: target.subModule === null ? undefined : target.subModule,
        sinceMs: bounds.sinceMs,
        untilMs: bounds.untilMs,
        wrongAutoRemove,
        // 排序只影响出题顺序；收藏/笔记页签不展示该控件，使用默认顺序
        order: kind === 'wrong' ? order : undefined
      });
      navigate(`/practice/${res.sessionId}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  /** 页头「背题模式」：按当前页签/时间范围整包开一场只浏览不判分的练习 */
  const startStudy = async (): Promise<void> => {
    if (busy || bounds === null) return;
    setError(null);
    setBusy(true);
    try {
      const res = await invoke('session:startByScope', {
        kind,
        sinceMs: bounds.sinceMs,
        untilMs: bounds.untilMs,
        wrongAutoRemove,
        order: kind === 'wrong' ? order : undefined,
        studyMode: true
      });
      navigate(`/practice/${res.sessionId}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const total = rows.reduce((s, r) => s + r.count, 0);
  const tab = TABS.find((t) => t.kind === kind) ?? TABS[0];
  // 提示文案随「订正自动移除」开关变化：关掉后不再宣称自动移出，避免误导
  const hint =
    kind === 'wrong'
      ? wrongAutoRemove
        ? '做题时答错的题会自动收进来；重新做对一次就自动移出。适合考前按知识点逐个清零。'
        : '做题时答错的题会自动收进来；当前已关闭「订正自动移除」，答对后仍保留在错题本，适合覆盖式复习。'
      : tab !== undefined
        ? tab.hint
        : '';
  const emptyHint =
    kind === 'wrong' && timeRange !== 'all'
      ? `所选时间范围内没有错题。试试切到「全部」时间，或去做几组题。`
      : HINTS[kind];

  return (
    <div className="mx-auto max-w-5xl space-y-4 p-6">
      <header className="flex items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">错题本</h1>
          <p className="mt-1 text-sm text-slate-500">{hint}</p>
        </div>
        <button
          type="button"
          className="btn-outline shrink-0 text-xs"
          disabled={busy || loading || rows.length === 0 || bounds === null}
          onClick={() => void startStudy()}
          title="以背题模式浏览当前范围的全部题目（不判分、不记录作答）"
        >
          背题模式
        </button>
      </header>

      {/* 页签：错题 / 收藏 / 笔记 */}
      <div className="flex gap-2">
        {TABS.map((t) => (
          <button
            key={t.kind}
            type="button"
            onClick={() => switchTab(t.kind)}
            className={`rounded-md px-4 py-1.5 text-sm transition-colors ${
              kind === t.kind
                ? 'bg-[#4775FE] font-medium text-white'
                : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-700'
            }`}
          >
            {KNOWLEDGE_KIND_LABELS[t.kind]}
          </button>
        ))}
        <span className="ml-auto self-center text-xs text-slate-500">
          {loading ? '统计中…' : `共 ${total} 道 · ${rows.length} 个知识点`}
        </span>
      </div>

      {/* 粉笔式筛选行：录入时间 + 订正自动移除开关 */}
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
              onClick={() => choosePresetRange(value)}
            >
              {label}
            </button>
          ))}
        </div>
        {/* 自定义日期范围：选择任一端即进入 custom 模式 */}
        <div className="flex flex-wrap items-center gap-1.5">
          <input
            type="date"
            className="input px-2 py-1 text-xs"
            aria-label="开始日期"
            value={customStart}
            max={customEnd === '' ? undefined : customEnd}
            onChange={(e) => changeCustomStart(e.target.value)}
          />
          <span className="text-xs text-slate-400">至</span>
          <input
            type="date"
            className="input px-2 py-1 text-xs"
            aria-label="结束日期"
            value={customEnd}
            min={customStart === '' ? undefined : customStart}
            onChange={(e) => changeCustomEnd(e.target.value)}
          />
          <button
            type="button"
            className={`chip ${
              timeRange === 'custom'
                ? 'border-blue-500 text-blue-600 dark:border-blue-400 dark:text-blue-300'
                : 'border-slate-300 text-slate-600 dark:border-slate-600 dark:text-slate-300'
            }`}
            aria-pressed={timeRange === 'custom'}
            onClick={applyCustomRange}
          >
            应用
          </button>
          {(customStart !== '' || customEnd !== '' || timeRange === 'custom') && (
            <button
              type="button"
              className="chip border-slate-300 text-slate-600 dark:border-slate-600 dark:text-slate-300"
              onClick={clearCustomRange}
            >
              清除日期
            </button>
          )}
        </div>
        {kind === 'wrong' && (
          <>
            <span
              className="text-xs text-slate-400"
              title="仅影响「开始练习」的出题顺序，不影响上方知识点计数"
            >
              排序
            </span>
            <div className="flex flex-wrap gap-1.5">
              {SCOPE_ORDERS.map((o) => (
                <button
                  key={o}
                  type="button"
                  className={`chip ${order === o ? 'border-blue-500 text-blue-600' : 'border-slate-300'}`}
                  onClick={() => setOrder(o)}
                >
                  {SCOPE_ORDER_LABELS[o]}
                </button>
              ))}
            </div>
          </>
        )}
        {kind === 'wrong' && (
          <label className="ml-auto flex cursor-pointer items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300">
            <input
              type="checkbox"
              className="accent-[#4775FE]"
              checked={wrongAutoRemove}
              onChange={(e) => setWrongAutoRemove(e.target.checked)}
            />
            订正正确自动移除错题
          </label>
        )}
      </div>

      {rangeError !== null && (
        <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-300">
          {rangeError}
        </div>
      )}

      {error !== null && (
        <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-300">
          {error}
        </div>
      )}

      {loading ? (
        <p className="py-10 text-center text-sm text-slate-500">加载中…</p>
      ) : rows.length === 0 ? (
        <div className="card p-10 text-center text-sm text-slate-500">
          {emptyHint}
          <div className="mt-4">
            <button type="button" className="btn-primary" onClick={() => navigate('/home')}>
              回首页去练习
            </button>
          </div>
        </div>
      ) : (
        <section className="px-4 py-2">
          <KnowledgeTree
            counts={rows}
            actionLabel="开始练习"
            actionStyle="pill"
            roomy
            onPractice={(t) => void start(t)}
          />
        </section>
      )}
    </div>
  );
}
