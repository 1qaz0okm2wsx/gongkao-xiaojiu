/**
 * routes/QuestionBankPage.tsx — 题库管理（提示词 3）：
 * 左侧模块树、右侧题目列表（react-virtuoso 虚拟滚动 + 无限加载，>2000 条流畅）、
 * 组合筛选、题目详情抽屉、编辑表单、全库查重。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Virtuoso } from 'react-virtuoso';
import { invoke } from '@renderer/lib/ipc';
import {
  DIFFICULTY_LABELS,
  EXAM_MODULE_LABELS,
  EXAM_MODULES,
  QUESTION_TYPE_LABELS
} from '@shared/constants';
import type {
  DedupeGroup,
  Question,
  QuestionSummary,
  Tag
} from '@shared/types';
import type { ListQuestionsReq, QuestionDetailRes } from '@main/ipc/contract';
import { QuestionEditor } from '@renderer/routes/QuestionEditor';
import { ImportWizard } from '@renderer/routes/ImportWizard';
import { MarkdownView } from '@renderer/components/common/MarkdownView';
import { SourceMissingNotice } from '@renderer/components/common/SourceMissingNotice';
import { isMissingSourceAnswer, isMissingSourceExplanation } from '@renderer/lib/sourceContent';
import { confirmDialog } from '@renderer/components/common/confirm';
import { useReloadOnContentChange } from '@renderer/lib/contentRefresh';
import { useFocusTrap } from '@renderer/lib/focusTrap';
import { describeTrueFalseAnswer } from '@shared/text';
import { FilePen, Pencil, Play, Plus, Search, Trash2, TriangleAlert } from 'lucide-react';

interface Filters {
  /** 题库管理只负责专项练习：始终排除历年试卷题 */
  scope: 'topic';
  module: string;
  subModule: string;
  type: string;
  difficulty: string;
  /** F-19：年份（精确匹配）/ 是否有图（后端 questionService 已支持） */
  year: string;
  hasImages: '' | 'yes' | 'no';
  keyword: string;
  tagId: string;
  favoriteOnly: boolean;
  wrongOnly: boolean;
  hasNote: boolean;
}

const REPAIR_FIELD_LABELS: Readonly<Record<string, string>> = {
  stem: '题干',
  explanation: '解析',
  correctAnswer: '答案',
  options: '选项',
  source: '来源'
};

function repairFieldLabel(field: string): string {
  return REPAIR_FIELD_LABELS[field] ?? field;
}

function formatRepairAt(ts: number): string {
  return new Date(ts).toLocaleString('zh-CN', { hour12: false });
}

const EMPTY_FILTERS: Filters = {
  scope: 'topic',
  module: '',
  subModule: '',
  type: '',
  difficulty: '',
  year: '',
  hasImages: '',
  keyword: '',
  tagId: '',
  favoriteOnly: false,
  wrongOnly: false,
  hasNote: false
};

const PAGE_SIZE = 50;
/** 与主进程 deleteQuestionsReqSchema 的上限保持一致：单次最多删 500 题 */
const MAX_BATCH_DELETE = 500;

/** UI 筛选状态 -> IPC 筛选条件（列表与导出共用，保证「导出当前筛选」与列表同口径） */
function toListFilters(filters: Filters): ListQuestionsReq['filters'] {
  // 难度下拉是精确等级（与选项文案一致）；后端 difficultyMin/Max 闭区间，
  // 只传 Min 会变成「难度 ≥ 所选」，用户选「中等」却得到中等+较难+很难。
  const difficulty =
    filters.difficulty !== '' ? Number.parseInt(filters.difficulty, 10) : undefined;
  const year = /^\d{4}$/.test(filters.year.trim()) ? Number(filters.year.trim()) : undefined;
  return {
    scope: 'topic',
    modules: filters.module !== '' ? [filters.module] : undefined,
    subModule: filters.subModule !== '' ? filters.subModule : undefined,
    types: filters.type !== '' ? [filters.type] : undefined,
    difficultyMin: difficulty,
    difficultyMax: difficulty,
    year,
    hasImages: filters.hasImages === '' ? undefined : filters.hasImages === 'yes',
    keyword: filters.keyword !== '' ? filters.keyword : undefined,
    tagIds: filters.tagId !== '' ? [filters.tagId] : undefined,
    favoriteOnly: filters.favoriteOnly || undefined,
    wrongOnly: filters.wrongOnly || undefined,
    hasNote: filters.hasNote || undefined
  };
}

export function QuestionBankPage({ embedded = false }: { embedded?: boolean } = {}): JSX.Element {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [page, setPage] = useState(1);
  const [items, setItems] = useState<QuestionSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  // 虚拟滚动 endReached 可能连发：ref 防重入（state 只供 Footer 文案）
  const loadingRef = useRef(false);
  // 请求序号：筛选快速切换时丢弃过期响应，保证最后一次筛选生效
  const requestSeqRef = useRef(0);
  // 首页搜索直达：挂载时读取 URL 的 keyword 预填一次，之后完全由用户输入接管
  const [filters, setFilters] = useState<Filters>(() => {
    const keyword = searchParams.get('keyword');
    return keyword !== null && keyword !== '' ? { ...EMPTY_FILTERS, keyword } : EMPTY_FILTERS;
  });
  const [tags, setTags] = useState<Tag[]>([]);
  /** 专项题库各模块题量：只显示真正有题的模块，避免把申论等空模块堆在左侧 */
  const [moduleTotals, setModuleTotals] = useState<Record<string, number>>({});
  const [tagError, setTagError] = useState<string | null>(null);
  const [detail, setDetail] = useState<QuestionDetailRes | null>(null);
  const [editing, setEditing] = useState<Question | null>(null);
  const [creating, setCreating] = useState(false);
  const [importing, setImporting] = useState(false);
  const [dedupeGroups, setDedupeGroups] = useState<DedupeGroup[] | null>(null);
  const detailDrawerRef = useRef<HTMLDivElement>(null);
  const dedupeDialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(detail !== null, detailDrawerRef);
  useFocusTrap(dedupeGroups !== null, dedupeDialogRef);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  // 批量选择：跨无限滚动页保留；重置加载 / 筛选变化 / 删除成功后清空
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [batchDeleting, setBatchDeleting] = useState(false);
  const [starting, setStarting] = useState(false);

  /** append=false 重置列表（筛选变化/删除后刷新）；true=无限加载追加下一页 */
  const load = useCallback(
    async (targetPage: number, append = false): Promise<void> => {
      // 追加加载防重入；重置加载必须放行（筛选快速切换时以最后一次为准）
      if (append && loadingRef.current) return;
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;
      // 重置加载（筛选变化 / 删除后刷新）清空选择；追加加载保留已有选择
      if (!append) setSelectedIds(new Set());
      loadingRef.current = true;
      setLoadingMore(true);
      try {
        const res = await invoke('question:list', {
          page: targetPage,
          pageSize: PAGE_SIZE,
          filters: toListFilters(filters)
        });
        // 过期响应（筛选已再次变化）直接丢弃
        if (seq !== requestSeqRef.current) return;
        setError(null);
        setTotal(res.total);
        setItems((prev) => (append ? [...prev, ...res.items] : res.items));
        setPage(targetPage);
      } catch (e) {
        if (seq === requestSeqRef.current) {
          setError(e instanceof Error ? e.message : String(e));
        }
      } finally {
        if (seq === requestSeqRef.current) {
          loadingRef.current = false;
          setLoadingMore(false);
        }
      }
    },
    [filters]
  );

  useEffect(() => {
    void load(1);
  }, [load]);

  // 顶栏全局搜索：已经在题库页时再次提交新关键字，URL 变化必须同步到筛选框
  const urlKeyword = searchParams.get('keyword');
  useEffect(() => {
    const keyword = urlKeyword ?? '';
    setFilters((prev) => (prev.keyword === keyword ? prev : { ...prev, keyword }));
  }, [urlKeyword]);

  // 后台导入完成：重新拉取第一页（不重挂组件，编辑中的题目草稿不丢）
  useReloadOnContentChange(() => load(1));

  // 标签字典（供筛选下拉；失败不阻塞题目列表，仅提示）
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await invoke('tag:list', {});
        if (!cancelled) {
          setTags(res.tags);
          setTagError(null);
        }
      } catch (e) {
        if (!cancelled) setTagError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // 左侧模块列表只展示专项题库里真正有题的模块（按标准模块顺序）
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await invoke('analytics:subModuleCatalog', {});
        if (cancelled) return;
        const totals: Record<string, number> = {};
        for (const row of res.rows) {
          totals[row.module] = (totals[row.module] ?? 0) + Number(row.total ?? 0);
        }
        setModuleTotals(totals);
      } catch {
        if (!cancelled) setModuleTotals({});
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // 滚动到底自动加载下一页
  const handleEndReached = useCallback(() => {
    if (loadingRef.current) return;
    if (page * PAGE_SIZE < total) void load(page + 1, true);
  }, [load, page, total]);

  // react-virtuoso 的自定义 Footer 须通过 components 传入；文案随加载状态更新
  const virtuosoComponents = useMemo(
    () => ({
      Footer: (): JSX.Element => (
        <div className="py-3 text-center text-xs text-slate-400">
          {items.length < total
            ? loadingMore
              ? '加载中…'
              : '继续滚动加载更多'
            : `已全部加载（共 ${total} 题）`}
        </div>
      )
    }),
    [items.length, total, loadingMore]
  );

  // 详情请求序号：连续快速点两道题时，先点题目的慢响应不能覆盖后点题目的详情
  const detailSeqRef = useRef(0);
  const openDetail = async (id: string): Promise<void> => {
    const seq = ++detailSeqRef.current;
    try {
      const res = await invoke('question:detail', { id });
      if (seq === detailSeqRef.current) setDetail(res);
    } catch (e) {
      if (seq === detailSeqRef.current) setError(e instanceof Error ? e.message : String(e));
    }
  };

  const removeQuestion = async (id: string): Promise<void> => {
    if (
      !(await confirmDialog({
        title: '确认删除',
        message:
          '确定删除该题吗？\n\n会级联删除作答记录、笔记、申论草稿与标签关联，并从专题 / 练习会话中剔除；此操作不可恢复。',
        confirmText: '删除',
        danger: true
      }))
    ) {
      return;
    }
    try {
      await invoke('question:delete', { ids: [id] });
      setDetail(null);
      // 从第 1 页重置重载（累积列表在筛选/删除后页码语义失效）
      await load(1);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const toggleSelected = useCallback((id: string): void => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  /** F-1：session:start 原先无渲染层调用 —— 用选中题直接开练（不写 paper_questions，不污染卷面关联） */
  const startSelected = async (): Promise<void> => {
    if (starting || batchDeleting || selectedIds.size === 0) return;
    const ids = [...selectedIds];
    if (ids.length > 500) {
      setError(`单次最多开始 500 题（当前已选 ${ids.length} 题），请分批选择。`);
      return;
    }
    setStarting(true);
    setError(null);
    try {
      const res = await invoke('session:start', {
        mode: 'random',
        title: `题库练习（${ids.length} 题）`,
        questionIds: ids
      });
      navigate(`/practice/${res.sessionId}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setStarting(false);
    }
  };

  /** 批量删除：一次 IPC 调用；成功后清空选择并从第 1 页重置重载 */
  const deleteSelected = async (): Promise<void> => {
    if (batchDeleting || selectedIds.size === 0) return;
    const ids = [...selectedIds];
    if (ids.length > MAX_BATCH_DELETE) {
      setError(`单次最多删除 ${MAX_BATCH_DELETE} 题（当前已选 ${ids.length} 题），请分批操作。`);
      return;
    }
    const confirmed = await confirmDialog({
      title: '确认批量删除',
      message:
        `确定删除选中的 ${ids.length} 题吗？\n\n` +
        '题目删除会级联删除作答记录、笔记、申论草稿、材料高亮与标签关联，并从专题 / 练习会话中剔除。\n\n' +
        '此操作不可恢复。',
      confirmText: '删除',
      danger: true
    });
    if (!confirmed) return;
    setBatchDeleting(true);
    setError(null);
    try {
      await invoke('question:delete', { ids });
      setSelectedIds(new Set());
      // 累积列表在删除后页码语义失效，统一重置到第 1 页
      await load(1);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBatchDeleting(false);
    }
  };

  const scanDedupe = async (): Promise<void> => {
    try {
      const res = await invoke('question:dedupeScan', {});
      setDedupeGroups(res.groups);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const hasFilters =
    filters.module !== '' ||
    filters.subModule !== '' ||
    filters.type !== '' ||
    filters.difficulty !== '' ||
    filters.year !== '' ||
    filters.hasImages !== '' ||
    filters.keyword !== '' ||
    filters.tagId !== '' ||
    filters.favoriteOnly ||
    filters.wrongOnly ||
    filters.hasNote;

  /** 导出题库：all=全库；filtered=当前筛选（与列表同口径）。savedPath=null 表示用户取消。 */
  const exportQuestions = async (
    format: 'json' | 'csv',
    scope: 'all' | 'filtered'
  ): Promise<void> => {
    if (exporting) return;
    setExporting(true);
    setExportNotice(null);
    setError(null);
    try {
      const res = await invoke('question:export', {
        format,
        // 题库管理只负责专项练习：即使选「全部」也只导出非历年试卷题
        scope: 'filtered',
        filters: scope === 'all' ? { scope: 'topic' } : toListFilters(filters)
      });
      setExportNotice(
        res.savedPath === null ? '已取消导出' : `已导出 ${res.count} 题到 ${res.savedPath}`
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setExporting(false);
    }
  };

  return (
    <div
      className={
        embedded
          ? 'flex h-[560px] min-h-0 flex-col overflow-hidden rounded-lg border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-800'
          : 'flex h-full min-h-0 flex-col'
      }
    >
      <div className="flex min-h-0 flex-1">
      {/* 左侧模块树 */}
      <aside className="w-44 shrink-0 overflow-auto border-r border-slate-200 bg-white p-2 dark:border-slate-700 dark:bg-slate-800">
        <div className="px-2 py-1 text-xs font-semibold text-slate-400">模块</div>
        <button
          type="button"
          onClick={() => setFilters((f) => ({ ...f, module: '' }))}
          className={`w-full rounded px-2 py-1.5 text-left text-sm ${
            filters.module === ''
              ? 'bg-blue-50 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300'
              : 'hover:bg-slate-100 dark:hover:bg-slate-700'
          }`}
        >
          全部模块
        </button>
        {EXAM_MODULES.filter((m) => (moduleTotals[m] ?? 0) > 0).map((m) => (
          <button
            key={m}
            type="button"
            onClick={() => setFilters((f) => ({ ...f, module: m }))}
            className={`flex w-full items-center justify-between rounded px-2 py-1.5 text-left text-sm ${
              filters.module === m
                ? 'bg-blue-50 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300'
                : 'hover:bg-slate-100 dark:hover:bg-slate-700'
            }`}
          >
            <span>{EXAM_MODULE_LABELS[m]}</span>
            <span className="text-[10px] text-slate-400">{moduleTotals[m]}</span>
          </button>
        ))}
        {Object.keys(moduleTotals).length === 0 && (
          <p className="px-2 py-1 text-[11px] leading-4 text-slate-400">
            还没有专项题目。历年试卷的题目不在题库管理里，只按卷练习。
          </p>
        )}
        <div className="mt-3 border-t border-slate-200 px-2 pt-2 dark:border-slate-700">
          <button type="button" onClick={() => void scanDedupe()} className="btn-ghost w-full text-xs">
            <TriangleAlert size={14} /> 全库查重
          </button>
        </div>
      </aside>

      {/* 右侧列表 */}
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="space-y-2 border-b border-slate-200 bg-white p-3 dark:border-slate-700 dark:bg-slate-800">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search size={14} className="absolute left-2 top-2.5 text-slate-400" />
              <input
                className="input w-56 pl-7"
                placeholder="搜索题干 / 解析"
                maxLength={200}
                value={filters.keyword}
                onChange={(e) => setFilters((f) => ({ ...f, keyword: e.target.value }))}
              />
            </div>
            <input
              className="input w-40"
              placeholder="考点（如 主旨概括）"
              aria-label="按考点筛选"
              maxLength={100}
              value={filters.subModule}
              onChange={(e) => setFilters((f) => ({ ...f, subModule: e.target.value }))}
            />
            <input
              className="input w-24"
              placeholder="年份"
              aria-label="按年份筛选"
              inputMode="numeric"
              maxLength={4}
              value={filters.year}
              onChange={(e) =>
                setFilters((f) => ({ ...f, year: e.target.value.replace(/\D/g, '') }))
              }
            />
            <select
              className="input w-28"
              aria-label="按是否有图筛选"
              value={filters.hasImages}
              onChange={(e) =>
                setFilters((f) => ({ ...f, hasImages: e.target.value as Filters['hasImages'] }))
              }
            >
              <option value="">图片不限</option>
              <option value="yes">只看有图</option>
              <option value="no">只看无图</option>
            </select>
            <select
              className="input w-28"
              value={filters.type}
              onChange={(e) => setFilters((f) => ({ ...f, type: e.target.value }))}
            >
              <option value="">全部题型</option>
              {Object.entries(QUESTION_TYPE_LABELS).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
            <select
              className="input w-24"
              value={filters.difficulty}
              onChange={(e) => setFilters((f) => ({ ...f, difficulty: e.target.value }))}
            >
              <option value="">难度</option>
              {[1, 2, 3, 4, 5].map((d) => (
                <option key={d} value={d}>
                  {DIFFICULTY_LABELS[d]}
                </option>
              ))}
            </select>
            <select
              className="input w-32"
              aria-label="按标签筛选"
              value={filters.tagId}
              onChange={(e) => setFilters((f) => ({ ...f, tagId: e.target.value }))}
            >
              <option value="">全部标签</option>
              {tags.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.category !== '' ? `${t.category} · ${t.name}` : t.name}
                </option>
              ))}
            </select>
            {(
              [
                ['favoriteOnly', '只看收藏'],
                ['wrongOnly', '只看错题'],
                ['hasNote', '只看有笔记']
              ] as const
            ).map(([key, label]) => (
              <label key={key} className="chip cursor-pointer gap-1 border-slate-300 px-2 py-1">
                <input
                  type="checkbox"
                  checked={filters[key]}
                  onChange={(e) => setFilters((f) => ({ ...f, [key]: e.target.checked }))}
                />
                {label}
              </label>
            ))}
            <div className="ml-auto flex gap-2">
              <select
                className="input w-36"
                aria-label="导出题库"
                defaultValue=""
                disabled={exporting}
                onChange={(e) => {
                  const value = e.currentTarget.value;
                  // 触发后复位，保证同一项可以连续选择（导出中由 disabled 防重复）
                  e.currentTarget.value = '';
                  if (value === '') return;
                  const [format, scope] = value.split(':');
                  if (
                    (format === 'json' || format === 'csv') &&
                    (scope === 'all' || scope === 'filtered')
                  ) {
                    void exportQuestions(format, scope);
                  }
                }}
              >
                <option value="">{exporting ? '导出中…' : '导出题库'}</option>
                <option value="json:all">导出专项题库 JSON</option>
                <option value="json:filtered" disabled={!hasFilters}>
                  导出当前筛选 JSON
                </option>
                <option value="csv:all">导出专项题库 CSV</option>
                <option value="csv:filtered" disabled={!hasFilters}>
                  导出当前筛选 CSV
                </option>
              </select>
              <button type="button" className="btn-outline" onClick={() => setImporting(true)}>
                导入题目
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={() => {
                  setCreating(true);
                  setEditing(null);
                }}
              >
                <Plus size={14} /> 新建题目
              </button>
            </div>
          </div>
          {tagError !== null && (
            <div className="text-xs text-red-600 dark:text-red-400">标签加载失败：{tagError}</div>
          )}
          {exportNotice !== null && (
            <div className="break-all text-xs text-green-600 dark:text-green-400">{exportNotice}</div>
          )}
          <div className="flex items-center justify-between gap-2 text-xs text-slate-500">
            <span>
              共 {total} 题（专项练习，不含历年试卷）
              {items.length < total ? ` · 已加载 ${items.length} 题，滚动到底自动加载` : ''}
            </span>
            <button
              type="button"
              className="btn-ghost shrink-0 px-2 py-0.5 text-xs"
              disabled={!hasFilters}
              onClick={() => {
                setFilters({ ...EMPTY_FILTERS });
                // URL 里的 keyword 只是首页搜索的预填来源；清空筛选必须同步清掉，
                // 否则刷新/后退会再次带回旧关键字。
                if (searchParams.get('keyword') !== null) {
                  setSearchParams({}, { replace: true });
                }
              }}
            >
              清空筛选
            </button>
          </div>
        </div>

        {selectedIds.size > 0 && (
          <div className="flex flex-wrap items-center gap-3 border-b border-red-200 bg-red-50 px-3 py-2 text-sm dark:border-red-900/60 dark:bg-red-950/30">
            <span className="font-medium text-slate-700 dark:text-slate-200">
              已选 {selectedIds.size} 题
            </span>
            <button
              type="button"
              className="btn-primary"
              disabled={batchDeleting || starting}
              onClick={() => void startSelected()}
            >
              <Play size={14} /> {starting ? '创建中…' : '开始练习选中题'}
            </button>
            <button
              type="button"
              className="btn bg-red-600 text-white hover:bg-red-700"
              disabled={batchDeleting || starting}
              onClick={() => void deleteSelected()}
            >
              <Trash2 size={14} /> {batchDeleting ? '删除中…' : '批量删除'}
            </button>
            <button
              type="button"
              className="btn-ghost"
              disabled={batchDeleting}
              onClick={() => setSelectedIds(new Set())}
            >
              取消选择
            </button>
          </div>
        )}

        {error !== null && <div className="p-3 text-sm text-red-600">{error}</div>}

        <div className="min-h-0 flex-1">
          {items.length === 0 ? (
            <p className="py-10 text-center text-sm text-slate-500">
              {loadingMore
                ? '加载中…'
                : filters.tagId !== ''
                  ? '当前标签下没有专项题目。试试切换标签或清空筛选。'
                  : '专项练习题库暂无题目。历年试卷的题目只在「历年试卷」中按卷练习，不计入这里。'}
            </p>
          ) : (
            <Virtuoso
              className="h-full"
              data={items}
              context={selectedIds}
              endReached={handleEndReached}
              increaseViewportBy={{ top: 200, bottom: 600 }}
              components={virtuosoComponents}
              itemContent={(_idx, q, selected) => (
                <div className="relative px-3 pb-2">
                  <button
                    type="button"
                    onClick={() => void openDetail(q.id)}
                    className={`card w-full py-3 pl-10 pr-3 text-left hover:border-blue-400 ${
                      selected.has(q.id) ? 'border-blue-400' : ''
                    }`}
                  >
                    <div className="flex items-center gap-2 text-xs text-slate-500">
                      <span className="rounded bg-blue-50 px-1.5 py-0.5 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300">
                        {EXAM_MODULE_LABELS[q.module]}
                      </span>
                      <span>{QUESTION_TYPE_LABELS[q.type]}</span>
                      <span>{DIFFICULTY_LABELS[q.difficulty]}</span>
                      {q.year !== null && <span>{q.year}</span>}
                      {q.source !== '' && <span className="truncate">{q.source}</span>}
                      {q.favorite && <span title="收藏">★</span>}
                      {q.wrong && <span title="最近答错" className="text-red-500">✗</span>}
                      {q.hasNote && <span title="有笔记">📝</span>}
                    </div>
                    <div className="mt-1.5 line-clamp-2 text-sm">{q.stem}</div>
                  </button>
                  {/* 覆盖在行首的复选框：点击不得触发详情（按钮为兄弟节点 + 显式阻断冒泡） */}
                  <label
                    className="absolute left-3 top-3.5 z-10 flex cursor-pointer items-center p-1"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <input
                      type="checkbox"
                      className="h-4 w-4 cursor-pointer accent-blue-600"
                      aria-label={`选择题目：${q.stem}`}
                      checked={selected.has(q.id)}
                      disabled={batchDeleting}
                      onChange={() => toggleSelected(q.id)}
                      onClick={(e) => e.stopPropagation()}
                    />
                  </label>
                </div>
              )}
            />
          )}
        </div>
      </div>
      </div>

      {/* 详情抽屉 */}
      {detail !== null && (
        <div className="fixed inset-0 z-40 flex justify-end bg-black/30" onClick={() => setDetail(null)}>
          <div
            ref={detailDrawerRef}
            role="dialog"
            aria-modal="true"
            aria-label="题目详情"
            className="h-full w-[560px] max-w-full overflow-auto bg-white p-5 dark:bg-slate-800"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-semibold">题目详情</h3>
              <div className="flex gap-2">
                {detail.question.module.startsWith('shenlun_') && (
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={() => {
                      const qid = detail.question.id;
                      setDetail(null);
                      navigate(`/essay/${qid}`);
                    }}
                  >
                    <FilePen size={14} /> 申论作答
                  </button>
                )}
                <button
                  type="button"
                  className="btn-outline"
                  onClick={() => {
                    setEditing(detail.question);
                    setDetail(null);
                  }}
                >
                  <Pencil size={14} /> 编辑
                </button>
                <button
                  type="button"
                  className="btn-outline text-red-600"
                  onClick={() => void removeQuestion(detail.question.id)}
                >
                  <Trash2 size={14} /> 删除
                </button>
                <button type="button" className="btn-ghost" onClick={() => setDetail(null)}>
                  关闭
                </button>
              </div>
            </div>
            {detail.repair !== null &&
              detail.repair !== undefined &&
              Array.isArray(detail.repair.details) &&
              detail.repair.details.length === 0 &&
              detail.repair.message !== '' && (
                <div className="mt-3 rounded-md border border-amber-200 bg-amber-50 p-2 text-xs text-amber-800 dark:border-amber-800 dark:bg-amber-900/30 dark:text-amber-200">
                  {detail.repair.message}
                </div>
              )}
            {error !== null && (
              <div className="mt-3 rounded-md border border-red-200 bg-red-50 p-2 text-xs text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-300">
                {error}
              </div>
            )}
            {detail.repair !== null &&
              detail.repair !== undefined &&
              Array.isArray(detail.repair.details) &&
              detail.repair.details.length > 0 && (
              <div className="mt-3 rounded-md border border-amber-200 bg-amber-50 p-2 text-xs text-amber-800 dark:border-amber-800 dark:bg-amber-900/30 dark:text-amber-200">
                来自源数据校验/修复：
                <ul className="mt-1 space-y-0.5">
                  {detail.repair.details.map((item, index) => (
                    <li key={`${item.field}-${item.repairedAt}-${index}`}>
                      {repairFieldLabel(item.field)}（
                      {item.status === 'repaired' ? '已修复' : '未解决'}）
                      {item.sourceFile !== null && (
                        <span className="text-amber-600"> · 源文件 {item.sourceFile}</span>
                      )}
                      <span className="text-amber-600"> · {formatRepairAt(item.repairedAt)}</span>
                      {(item.before !== '' || item.after !== '') && (
                        <span
                          className="text-amber-600"
                          title={`修复前：${item.before}\n修复后：${item.after}`}
                        >
                          {' '}· 修复前 {item.before.length} 字符 → 修复后 {item.after.length} 字符
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {detail.question.material !== null && detail.question.material.trim() !== '' && (
              <div className="mt-3 rounded-md border border-amber-100 bg-amber-50/70 p-3 dark:border-slate-700 dark:bg-slate-800/60">
                <div className="mb-1 text-xs font-semibold text-slate-500">材料</div>
                <MarkdownView content={detail.question.material} className="text-sm" />
              </div>
            )}
            <MarkdownView content={detail.question.stem} className="mt-3" />
            {detail.question.options !== null && (
              <ul className="mt-2 space-y-1 text-sm">
                {Object.entries(detail.question.options).map(([letter, text]) => (
                  <li key={letter} className="flex gap-2">
                    <span className="font-medium">{letter}. </span>
                    <MarkdownView content={text} className="option-text min-w-0 flex-1" />
                  </li>
                ))}
              </ul>
            )}
            <div className="mt-3 rounded-md bg-green-50 p-3 text-sm text-green-800 dark:bg-green-900/30 dark:text-green-300">
              正确答案：
              {isMissingSourceAnswer(detail.question.correctAnswer)
                ? '源数据缺失'
                : detail.question.type === 'true_false'
                  ? describeTrueFalseAnswer(detail.question.correctAnswer, detail.question.options)
                  : Array.isArray(detail.question.correctAnswer)
                    ? detail.question.correctAnswer.join('、')
                    : detail.question.correctAnswer}
            </div>
            {isMissingSourceAnswer(detail.question.correctAnswer) && (
              <SourceMissingNotice kind="answer" />
            )}
            {isMissingSourceExplanation(detail.question.explanation) ? (
              <SourceMissingNotice kind="explanation" />
            ) : (
              detail.question.explanation !== '' && (
                <div className="mt-3">
                  <div className="text-xs font-semibold text-slate-500">解析</div>
                  <MarkdownView content={detail.question.explanation} />
                </div>
              )
            )}
            {detail.question.tags.length > 0 && (
              <div className="mt-3">
                <div className="text-xs font-semibold text-slate-500">标签</div>
                <div className="mt-1 flex flex-wrap gap-1">
                  {detail.question.tags.map((t) => (
                    <span key={t} className="chip border-slate-300 text-slate-600">
                      {t}
                    </span>
                  ))}
                </div>
              </div>
            )}
            <div className="mt-4">
              <div className="text-xs font-semibold text-slate-500">历史作答（{detail.records.length}）</div>
              <ul className="mt-1 space-y-1 text-xs text-slate-600 dark:text-slate-300">
                {detail.records.slice(0, 10).map((r) => (
                  <li key={r.id} className="flex items-center gap-2">
                    <span
                      className={
                        r.isCorrect === true
                          ? 'text-green-600'
                          : r.isCorrect === false
                            ? 'text-red-600'
                            : 'text-slate-400'
                      }
                    >
                      {r.isCorrect === true ? '✓ 正确' : r.isCorrect === false ? '✗ 错误' : '— 未判分'}
                    </span>
                    <span>用时 {r.timeSpentSeconds}s</span>
                    <span>{new Date(r.answeredAt).toLocaleString('zh-CN', { hour12: false })}</span>
                  </li>
                ))}
              </ul>
            </div>
            {detail.notes.length > 0 && (
              <div className="mt-4">
                <div className="text-xs font-semibold text-slate-500">关联笔记（{detail.notes.length}）</div>
                <ul className="mt-1 space-y-1 text-xs">
                  {detail.notes.map((n) => (
                    <li key={n.id} className="truncate text-slate-600 dark:text-slate-300">
                      {n.title || n.excerpt}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </div>
      )}

      {/* 编辑器 */}
      {(creating || editing !== null) && (
        <QuestionEditor
          initial={editing}
          onClose={() => {
            setCreating(false);
            setEditing(null);
          }}
          onSaved={async () => {
            setCreating(false);
            setEditing(null);
            // 虚拟滚动下 load(page) 会把累积列表替换为单页，保存后统一重置到第 1 页
            await load(1);
          }}
        />
      )}

      {/* 导入向导 */}
      {importing && (
        <ImportWizard
          onClose={() => setImporting(false)}
          onDone={async () => {
            setImporting(false);
            await load(1);
          }}
        />
      )}

      {/* 查重结果 */}
      {dedupeGroups !== null && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/30 p-6" onClick={() => setDedupeGroups(null)}>
          <div
            ref={dedupeDialogRef}
            role="dialog"
            aria-modal="true"
            aria-label="全库查重结果"
            className="card max-h-[70vh] w-[640px] max-w-full overflow-auto p-5"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-lg font-semibold">全库查重（{dedupeGroups.length} 组疑似重复）</h3>
            {error !== null && (
              <div className="mt-2 rounded-md border border-red-200 bg-red-50 p-2 text-xs text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-300">
                {error}
              </div>
            )}
            {dedupeGroups.length === 0 && <p className="mt-3 text-sm text-slate-500">题库很干净，没有重复题干。</p>}
            <ul className="mt-3 space-y-3">
              {dedupeGroups.map((g) => (
                <li key={g.fingerprint} className="rounded-md border border-slate-200 p-3 text-sm dark:border-slate-600">
                  <div className="line-clamp-1 text-slate-500">{g.preview}</div>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {g.questionIds.map((id, idx) => (
                      <span key={id} className="rounded bg-slate-100 px-2 py-0.5 text-xs dark:bg-slate-700">
                        {idx === 0 ? '保留' : '重复'} #{id.slice(0, 8)}
                      </span>
                    ))}
                  </div>
                  <button
                    type="button"
                    className="btn-outline mt-2"
                    onClick={async () => {
                      try {
                        const [keep, ...rest] = g.questionIds;
                        if (keep !== undefined && rest.length > 0) {
                          if (
                            !(await confirmDialog({
                              title: '合并重复题',
                              message: `合并这组重复题？将保留 #${keep.slice(0, 8)}，删除其余 ${rest.length} 题及其笔记/作答记录，不可恢复。`,
                              confirmText: '合并',
                              danger: true
                            }))
                          ) {
                            return;
                          }
                          await invoke('question:mergeDuplicates', { keepId: keep, removeIds: rest });
                        }
                        const res = await invoke('question:dedupeScan', {});
                        setDedupeGroups(res.groups);
                        await load(1);
                      } catch (e) {
                        setError(e instanceof Error ? e.message : String(e));
                      }
                    }}
                  >
                    合并：保留第一条，删除其余
                  </button>
                </li>
              ))}
            </ul>
            <div className="mt-4 text-right">
              <button type="button" className="btn-ghost" onClick={() => setDedupeGroups(null)}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
