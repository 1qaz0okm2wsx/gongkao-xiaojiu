/**
 * routes/HistoryPage.tsx — 练习历史（对标粉笔「练习历史 → 全部」）。
 *
 * 分页列出全部练习场次：名称 / 类型（试卷·专题·练习）/ 开始时间 / 用时 / 得分 / 状态。
 * 未交卷的场次可「继续做题」，已交卷的场次可「查看报告」（复盘模式）。
 * 支持勾选当前页批量删除（级联清作答记录）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ChevronLeft, ChevronRight, Trash2 } from 'lucide-react';
import { invoke } from '@renderer/lib/ipc';
import { useReloadOnContentChange } from '@renderer/lib/contentRefresh';
import { useFocusTrap } from '@renderer/lib/focusTrap';
import { confirmDialog } from '@renderer/components/common/confirm';
import { ReportTabs } from '@renderer/components/report/ReportTabs';
import type { AnswerRecordView, PracticeSessionSummary, Question } from '@shared/types';

const PAGE_SIZE = 20;

type HistoryDetail = { questions: Question[]; records: AnswerRecordView[] };
const DAY_MS = 86_400_000;

/**
 * 练习历史类型筛选。背题模式已于 schema v14 移除（见 main/db/client.ts 迁移），
 * 故不再有 'study' 选项——列表里也不可能有 study_mode=1 的场次。
 */
type SessionKindFilter = 'all' | 'practice' | 'paper' | 'drill';
type TimeRangeFilter = 'all' | '7d' | '30d';

const KIND_FILTERS: ReadonlyArray<{ value: SessionKindFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'practice', label: '练习' },
  { value: 'paper', label: '试卷' },
  { value: 'drill', label: '专题练习' }
];

const RANGE_FILTERS: ReadonlyArray<{ value: TimeRangeFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: '7d', label: '最近7天' },
  { value: '30d', label: '最近30天' }
];

/** 时间筛选统一换算为开始时间下界（按本地当前时刻向前推） */
function sinceMsFor(range: TimeRangeFilter): number | undefined {
  if (range === '7d') return Date.now() - 7 * DAY_MS;
  if (range === '30d') return Date.now() - 30 * DAY_MS;
  return undefined;
}

function modeTag(mode: PracticeSessionSummary['mode']): string {
  if (mode === 'paper') return '试卷';
  if (mode === 'special_drill') return '专题';
  return '练习';
}

function formatWhen(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}.${pad(d.getMonth() + 1)}.${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatDuration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m > 0 ? `${m} 分 ${s} 秒` : `${s} 秒`;
}

/** 删除二次确认文案：明确级联影响与不可恢复 */
function deleteConfirmMessage(count: number): string {
  const scope = count === 1 ? '该场次' : '这些场次';
  return (
    `确定删除选中的 ${count} 场练习吗？\n\n` +
    `删除后${scope}的作答记录会一并删除，错题本/正确率会按剩余记录重新计算，且不可恢复。\n\n` +
    '注意：已生成的预测分趋势快照记录的是各次交卷当时的累计值，删除更早的场次不会回溯减少更晚快照里的累计答题数。'
  );
}

export function HistoryPage(): JSX.Element {
  const navigate = useNavigate();
  const [items, setItems] = useState<PracticeSessionSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // 页头筛选：类型（全部/练习/试卷/专题练习）+ 时间（全部/最近7天/最近30天）
  const [kindFilter, setKindFilter] = useState<SessionKindFilter>('all');
  const [timeFilter, setTimeFilter] = useState<TimeRangeFilter>('all');
  // 请求序号：快速切换筛选时丢弃过期响应，保证最后一次筛选生效
  const requestSeqRef = useRef(0);
  // 当前页勾选的场次 id（翻页/重新加载时清空）
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [deleting, setDeleting] = useState(false);
  const headerCheckboxRef = useRef<HTMLInputElement>(null);
  const [detail, setDetail] = useState<HistoryDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const detailDialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(detail !== null, detailDialogRef);

  const openDetail = async (sessionId: string): Promise<void> => {
    setDetailLoading(true);
    try {
      const res = await invoke('session:get', { id: sessionId });
      setDetail({ questions: res.questions, records: res.records });
    } catch (e) {
      setError(`读取本场题目失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setDetailLoading(false);
    }
  };

  const load = useCallback(
    async (p: number): Promise<void> => {
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;
      setLoading(true);
      try {
        const res = await invoke('session:list', {
          page: p,
          pageSize: PAGE_SIZE,
          kind: kindFilter,
          sinceMs: sinceMsFor(timeFilter),
          hideEmpty: true
        });
        // 过期响应（筛选已再次变化）直接丢弃
        if (seq !== requestSeqRef.current) return;
        setItems(res.items);
        setTotal(res.total);
        setSelected(new Set());
        setError(null);
        // 当前页已删空且不在第 1 页：自动回前一页（delete 后 reload 也复用此逻辑）
        if (res.items.length === 0 && p > 1) {
          setPage(p - 1);
        }
      } catch (e) {
        if (seq === requestSeqRef.current) {
          setError(`加载失败：${e instanceof Error ? e.message : String(e)}`);
        }
      } finally {
        if (seq === requestSeqRef.current) setLoading(false);
      }
    },
    [kindFilter, timeFilter]
  );

  useEffect(() => {
    void load(page);
  }, [load, page]);

  useReloadOnContentChange(() => load(page));

  // 删除成功后必须用「最新一次渲染」的筛选条件重载：removeSessions 的闭包可能是
  // 用户点删除那一刻的旧筛选，若期间切换了类型/时间，旧筛选结果会覆盖新筛选。
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  }, [load]);

  /** 筛选变化：回到第 1 页并清空已选（effect 会按新筛选重新拉取） */
  const changeKindFilter = (value: SessionKindFilter): void => {
    if (value === kindFilter) return;
    setKindFilter(value);
    setPage(1);
    setSelected(new Set());
  };

  const changeTimeFilter = (value: TimeRangeFilter): void => {
    if (value === timeFilter) return;
    setTimeFilter(value);
    setPage(1);
    setSelected(new Set());
  };

  const isFiltered = kindFilter !== 'all' || timeFilter !== 'all';

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  // 删除/筛选后总数变短时，把页码夹回最后一页，避免落在空页
  useEffect(() => {
    setPage((prev) => Math.min(prev, totalPages));
  }, [totalPages]);
  const allSelected = items.length > 0 && items.every((s) => selected.has(s.id));
  const someSelected = items.some((s) => selected.has(s.id));

  // 全选框的半选态只能通过 DOM 属性设置
  useEffect(() => {
    if (headerCheckboxRef.current !== null) {
      headerCheckboxRef.current.indeterminate = someSelected && !allSelected;
    }
  }, [someSelected, allSelected]);

  const toggleAll = (): void => {
    setSelected(allSelected ? new Set() : new Set(items.map((s) => s.id)));
  };

  const toggleOne = (id: string): void => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  /** 批量/单条共用删除逻辑：二次确认 → session:delete → 清空选择并重载当前页 */
  const removeSessions = async (ids: string[]): Promise<void> => {
    if (deleting || ids.length === 0) return;
    if (
      !(await confirmDialog({
        title: '确认删除',
        message: deleteConfirmMessage(ids.length),
        confirmText: '删除',
        danger: true
      }))
    ) {
      return;
    }
    setDeleting(true);
    setError(null);
    try {
      await invoke('session:delete', { ids });
      setSelected(new Set());
      await loadRef.current(page);
    } catch (e) {
      setError(`删除失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="mx-auto max-w-5xl space-y-4 p-6">
      <ReportTabs active="history" />
      <header>
        <p className="text-sm text-slate-500">共 {total} 场练习，按开始时间倒序。</p>
        {/* 粉笔式筛选行：类型 + 录入时间 */}
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
          <span className="text-xs text-slate-400">类型</span>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="按类型筛选">
            {KIND_FILTERS.map(({ value, label }) => (
              <button
                key={value}
                type="button"
                className={`chip ${
                  kindFilter === value
                    ? 'border-blue-500 text-blue-600 dark:border-blue-400 dark:text-blue-300'
                    : 'border-slate-300 text-slate-600 dark:border-slate-600 dark:text-slate-300'
                }`}
                aria-pressed={kindFilter === value}
                onClick={() => changeKindFilter(value)}
              >
                {label}
              </button>
            ))}
          </div>
          <span className="text-xs text-slate-400">时间</span>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="按开始时间筛选">
            {RANGE_FILTERS.map(({ value, label }) => (
              <button
                key={value}
                type="button"
                className={`chip ${
                  timeFilter === value
                    ? 'border-blue-500 text-blue-600 dark:border-blue-400 dark:text-blue-300'
                    : 'border-slate-300 text-slate-600 dark:border-slate-600 dark:text-slate-300'
                }`}
                aria-pressed={timeFilter === value}
                onClick={() => changeTimeFilter(value)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </header>

      {error !== null && (
        <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-300">
          {error}
        </div>
      )}

      {/* 勾选后的批量操作条 */}
      {selected.size > 0 && (
        <div className="card flex flex-wrap items-center gap-3 border-blue-200 bg-blue-50/60 px-4 py-2.5 text-sm dark:border-blue-800 dark:bg-blue-900/20">
          <span className="font-medium text-slate-700 dark:text-slate-200">已选 {selected.size} 场</span>
          <button
            type="button"
            className="btn bg-red-600 px-3 py-1 text-xs text-white hover:bg-red-700"
            disabled={deleting}
            onClick={() => void removeSessions(Array.from(selected))}
          >
            <Trash2 size={13} /> {deleting ? '删除中…' : '批量删除'}
          </button>
          <button
            type="button"
            className="btn-ghost px-2 py-1 text-xs"
            disabled={deleting}
            onClick={() => setSelected(new Set())}
          >
            取消选择
          </button>
        </div>
      )}

      {loading && items.length === 0 ? (
        <p className="py-10 text-center text-sm text-slate-500">加载中…</p>
      ) : items.length === 0 ? (
        <div className="card p-10 text-center text-sm text-slate-500">
          {isFiltered ? '当前筛选下没有记录，试试切换筛选条件。' : '还没有练习记录。'}
        </div>
      ) : (
        <table className="card w-full text-left text-sm">
          <thead>
            <tr className="border-b border-slate-200 text-xs text-slate-500 dark:border-slate-700">
              <th className="w-10 px-4 py-2.5 font-medium">
                <input
                  ref={headerCheckboxRef}
                  type="checkbox"
                  className="accent-[#4775FE]"
                  aria-label="全选当前页"
                  title="全选当前页"
                  checked={allSelected}
                  disabled={deleting}
                  onChange={toggleAll}
                />
              </th>
              <th className="px-4 py-2.5 font-medium">名称</th>
              <th className="px-4 py-2.5 font-medium">类型</th>
              <th className="px-4 py-2.5 font-medium">开始时间</th>
              <th className="px-4 py-2.5 text-right font-medium">用时</th>
              <th className="px-4 py-2.5 text-right font-medium">得分</th>
              <th className="px-4 py-2.5 text-right font-medium">状态</th>
              <th className="px-4 py-2.5 text-right font-medium">操作</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-700/60">
            {items.map((s) => {
              const done = s.finishedAt !== null;
              // 纯主观（申论）场次没有客观判分，显示「—」而不是 0 分。
              const score =
                done && s.judgedCount > 0
                  ? Math.round((s.correctCount / s.judgedCount) * 100)
                  : null;
              const checked = selected.has(s.id);
              return (
                <tr
                  key={s.id}
                  className={`transition-colors hover:bg-slate-50 dark:hover:bg-slate-700/40 ${
                    checked ? 'bg-blue-50/50 dark:bg-blue-900/10' : ''
                  }`}
                >
                  <td className="px-4 py-2.5">
                    <input
                      type="checkbox"
                      className="accent-[#4775FE]"
                      aria-label={`选择 ${s.title}`}
                      checked={checked}
                      disabled={deleting}
                      onChange={() => toggleOne(s.id)}
                    />
                  </td>
                  <td className="max-w-[22rem] truncate px-4 py-2.5 font-medium" title={s.title}>
                    {s.title}
                  </td>
                  <td className="px-4 py-2.5">
                    <div className="flex flex-wrap items-center gap-1">
                      <span className="rounded bg-blue-50 px-1.5 py-0.5 text-[10px] text-[#4775FE] dark:bg-blue-900/40 dark:text-blue-300">
                        {modeTag(s.mode)}
                      </span>
                    </div>
                  </td>
                  <td className="px-4 py-2.5 text-xs text-slate-500">{formatWhen(s.startedAt)}</td>
                  <td className="px-4 py-2.5 text-right text-xs text-slate-500">
                    {done ? formatDuration(s.totalTimeSeconds) : '—'}
                  </td>
                  <td className="px-4 py-2.5 text-right font-semibold text-slate-700 dark:text-slate-200">
                    {score === null ? '—' : `${score}`}
                  </td>
                  <td className="px-4 py-2.5 text-right">
                    {done ? (
                      <span className="rounded-full bg-slate-100 px-2.5 py-1 text-xs text-slate-500 dark:bg-slate-700 dark:text-slate-300">
                        已完成
                      </span>
                    ) : (
                      <span className="rounded-full bg-red-50 px-2.5 py-1 text-xs text-red-500 dark:bg-red-900/30 dark:text-red-300">
                        继续做题
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-right">
                    <div className="flex items-center justify-end gap-1">
                      <button
                        type="button"
                        className="btn-ghost px-2 py-1 text-xs"
                        onClick={(e) => {
                          e.stopPropagation();
                          void openDetail(s.id);
                        }}
                      >
                        题目
                      </button>
                      <button
                        type="button"
                        className="btn-ghost px-2 py-1 text-xs"
                        onClick={(e) => {
                          e.stopPropagation();
                          navigate(`/practice/${s.id}`);
                        }}
                      >
                        {done ? '查看报告' : '继续'}
                      </button>
                      <button
                        type="button"
                        className="btn-ghost px-2 py-1 text-xs text-red-600 hover:bg-red-50 dark:text-red-300 dark:hover:bg-red-900/30"
                        disabled={deleting}
                        onClick={(e) => {
                          e.stopPropagation();
                          void removeSessions([s.id]);
                        }}
                      >
                        删除
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      {detail !== null && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4"
          onClick={() => setDetail(null)}
        >
          <div
            ref={detailDialogRef}
            role="dialog"
            aria-modal="true"
            aria-label="本场做了哪些题"
            className="flex max-h-[86vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl bg-white shadow-xl dark:bg-slate-800"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3 dark:border-slate-700">
              <h2 className="text-sm font-semibold">本场做了哪些题</h2>
              <button type="button" className="btn-ghost px-2 py-1 text-xs" onClick={() => setDetail(null)}>
                关闭
              </button>
            </div>
            <ul className="min-h-0 flex-1 divide-y divide-slate-100 overflow-auto px-4 py-2 text-sm dark:divide-slate-700/60">
              {detail.questions.map((q, i) => {
                const record = detail.records.find((r) => r.questionId === q.id);
                const answer = record?.userAnswer;
                const answerText =
                  answer === null || answer === undefined || answer === ''
                    ? '未作答'
                    : Array.isArray(answer)
                      ? answer.join('')
                      : String(answer);
                return (
                  <li key={q.id} className="py-2.5">
                    <div className="flex items-start gap-2">
                      <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500 dark:bg-slate-700 dark:text-slate-300">
                        {i + 1}
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="line-clamp-2 text-slate-700 dark:text-slate-200">{q.stem.replace(/<[^>]+>/g, '')}</p>
                        <div className="mt-1 flex flex-wrap gap-3 text-[11px] text-slate-400">
                          <span>作答：{answerText}</span>
                          <span className={record?.isCorrect === true ? 'text-emerald-600' : record?.isCorrect === false ? 'text-red-500' : ''}>
                            {record?.isCorrect === true ? '正确' : record?.isCorrect === false ? '错误' : '未判分'}
                          </span>
                        </div>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
      )}
      {detailLoading && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/30 text-sm text-white">
          正在读取本场题目…
        </div>
      )}
      {totalPages > 1 && (
        <div className="flex items-center justify-center gap-2">
          <button
            type="button"
            className="btn-ghost px-2 py-1"
            disabled={page <= 1 || deleting}
            onClick={() => setPage((v) => Math.max(1, v - 1))}
          >
            <ChevronLeft size={14} />
          </button>
          <span className="text-xs text-slate-500">
            {page} / {totalPages}
          </span>
          <button
            type="button"
            className="btn-ghost px-2 py-1"
            disabled={page >= totalPages || deleting}
            onClick={() => setPage((v) => Math.min(totalPages, v + 1))}
          >
            <ChevronRight size={14} />
          </button>
        </div>
      )}
    </div>
  );
}
