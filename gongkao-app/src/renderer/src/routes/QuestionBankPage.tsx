/**
 * routes/QuestionBankPage.tsx — 题库管理（提示词 3）：
 * 左侧模块树、右侧题目列表（react-virtuoso 虚拟滚动 + 无限加载，>2000 条流畅）、
 * 组合筛选、题目详情抽屉、编辑表单、全库查重。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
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
  QuestionSummary
} from '@shared/types';
import type { QuestionDetailRes } from '@main/ipc/contract';
import { QuestionEditor } from '@renderer/routes/QuestionEditor';
import { ImportWizard } from '@renderer/routes/ImportWizard';
import { MarkdownView } from '@renderer/components/common/MarkdownView';
import { FilePen, Pencil, Plus, Search, Trash2, TriangleAlert } from 'lucide-react';

interface Filters {
  module: string;
  subModule: string;
  type: string;
  difficulty: string;
  keyword: string;
  favoriteOnly: boolean;
  wrongOnly: boolean;
  hasNote: boolean;
}

const EMPTY_FILTERS: Filters = {
  module: '',
  subModule: '',
  type: '',
  difficulty: '',
  keyword: '',
  favoriteOnly: false,
  wrongOnly: false,
  hasNote: false
};

const PAGE_SIZE = 50;

export function QuestionBankPage(): JSX.Element {
  const navigate = useNavigate();
  const [page, setPage] = useState(1);
  const [items, setItems] = useState<QuestionSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  // 虚拟滚动 endReached 可能连发：ref 防重入（state 只供 Footer 文案）
  const loadingRef = useRef(false);
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);
  const [detail, setDetail] = useState<QuestionDetailRes | null>(null);
  const [editing, setEditing] = useState<Question | null>(null);
  const [creating, setCreating] = useState(false);
  const [importing, setImporting] = useState(false);
  const [dedupeGroups, setDedupeGroups] = useState<DedupeGroup[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  /** append=false 重置列表（筛选变化/删除后刷新）；true=无限加载追加下一页 */
  const load = useCallback(
    async (targetPage: number, append = false): Promise<void> => {
      if (loadingRef.current) return;
      loadingRef.current = true;
      setLoadingMore(true);
      try {
        setError(null);
        const res = await invoke('question:list', {
          page: targetPage,
          pageSize: PAGE_SIZE,
          filters: {
            modules: filters.module !== '' ? [filters.module] : undefined,
            subModule: filters.subModule !== '' ? filters.subModule : undefined,
            types: filters.type !== '' ? [filters.type] : undefined,
            difficultyMin:
              filters.difficulty !== '' ? Number.parseInt(filters.difficulty, 10) : undefined,
            keyword: filters.keyword !== '' ? filters.keyword : undefined,
            favoriteOnly: filters.favoriteOnly || undefined,
            wrongOnly: filters.wrongOnly || undefined,
            hasNote: filters.hasNote || undefined
          }
        });
        setTotal(res.total);
        setItems((prev) => (append ? [...prev, ...res.items] : res.items));
        setPage(targetPage);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        loadingRef.current = false;
        setLoadingMore(false);
      }
    },
    [filters]
  );

  useEffect(() => {
    void load(1);
  }, [load]);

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

  const openDetail = async (id: string): Promise<void> => {
    const res = await invoke('question:detail', { id });
    setDetail(res);
  };

  const removeQuestion = async (id: string): Promise<void> => {
    await invoke('question:delete', { ids: [id] });
    setDetail(null);
    // 从第 1 页重置重载（累积列表在筛选/删除后页码语义失效）
    await load(1);
  };

  const scanDedupe = async (): Promise<void> => {
    const res = await invoke('question:dedupeScan', {});
    setDedupeGroups(res.groups);
  };

  return (
    <div className="flex h-full min-h-0">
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
        {EXAM_MODULES.map((m) => (
          <button
            key={m}
            type="button"
            onClick={() => setFilters((f) => ({ ...f, module: m }))}
            className={`w-full rounded px-2 py-1.5 text-left text-sm ${
              filters.module === m
                ? 'bg-blue-50 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300'
                : 'hover:bg-slate-100 dark:hover:bg-slate-700'
            }`}
          >
            {EXAM_MODULE_LABELS[m]}
          </button>
        ))}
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
                value={filters.keyword}
                onChange={(e) => setFilters((f) => ({ ...f, keyword: e.target.value }))}
              />
            </div>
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
          <div className="text-xs text-slate-500">
            共 {total} 题{items.length < total ? ` · 已加载 ${items.length} 题，滚动到底自动加载` : ''}
          </div>
        </div>

        {error !== null && <div className="p-3 text-sm text-red-600">{error}</div>}

        <div className="min-h-0 flex-1">
          {items.length === 0 ? (
            <p className="py-10 text-center text-sm text-slate-500">
              没有符合条件的题目。试试「导入题目」批量导入 JSON / CSV 题库。
            </p>
          ) : (
            <Virtuoso
              className="h-full"
              data={items}
              endReached={handleEndReached}
              increaseViewportBy={{ top: 200, bottom: 600 }}
              components={virtuosoComponents}
              itemContent={(_idx, q) => (
                <div className="px-3 pb-2">
                  <button
                    type="button"
                    onClick={() => void openDetail(q.id)}
                    className="card w-full p-3 text-left hover:border-blue-400"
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
                </div>
              )}
            />
          )}
        </div>
      </div>

      {/* 详情抽屉 */}
      {detail !== null && (
        <div className="fixed inset-0 z-40 flex justify-end bg-black/30" onClick={() => setDetail(null)}>
          <div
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
            <MarkdownView content={detail.question.stem} className="mt-3" />
            {detail.question.options !== null && (
              <ul className="mt-2 space-y-1 text-sm">
                {Object.entries(detail.question.options).map(([letter, text]) => (
                  <li key={letter}>
                    <span className="font-medium">{letter}. </span>
                    {text}
                  </li>
                ))}
              </ul>
            )}
            <div className="mt-3 rounded-md bg-green-50 p-3 text-sm text-green-800 dark:bg-green-900/30 dark:text-green-300">
              正确答案：
              {Array.isArray(detail.question.correctAnswer)
                ? detail.question.correctAnswer.join('、')
                : detail.question.correctAnswer}
            </div>
            {detail.question.explanation !== '' && (
              <div className="mt-3">
                <div className="text-xs font-semibold text-slate-500">解析</div>
                <MarkdownView content={detail.question.explanation} />
              </div>
            )}
            {detail.question.tags.length > 0 && (
              <div className="mt-3 flex flex-wrap gap-1">
                {detail.question.tags.map((t) => (
                  <span key={t} className="chip border-slate-300 text-slate-600">
                    {t}
                  </span>
                ))}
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
            className="card max-h-[70vh] w-[640px] max-w-full overflow-auto p-5"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-lg font-semibold">全库查重（{dedupeGroups.length} 组疑似重复）</h3>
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
                      const [keep, ...rest] = g.questionIds;
                      if (keep !== undefined && rest.length > 0) {
                        await invoke('question:mergeDuplicates', { keepId: keep, removeIds: rest });
                      }
                      const res = await invoke('question:dedupeScan', {});
                      setDedupeGroups(res.groups);
                      await load(1);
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
