/**
 * components/review/QuestionReviewList.tsx — 错题 / 收藏 / 笔记的按题卡片列表。
 *
 * 数据口径仍走 question:list 的 wrongOnly / favoriteOnly / hasNote；
 * 每题再取一次详情，展示题干、选项、正确答案、解析和可直接输入的笔记框。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { invoke } from '@renderer/lib/ipc';
import { Search } from 'lucide-react';
import { QuestionReviewCard } from './QuestionReviewCard';
import type { QuestionDetailRes } from '@main/ipc/contract';
import type { KnowledgeKind, QuestionSummary, ScopeOrder } from '@shared/types';

const PAGE_SIZE = 20;

interface Item {
  summary: QuestionSummary;
  detail: QuestionDetailRes | null;
}

const EMPTY_HINTS: Record<KnowledgeKind, string> = {
  wrong: '还没有错题。做题时答错的题会自动出现在这里。',
  favorite: '还没有收藏。做题页点题目右上角的星标即可收藏。',
  note: '还没有笔记。做题后在答案解析下方直接输入，3 秒自动保存。'
};

export function QuestionReviewList({
  kind,
  sinceMs,
  untilMs,
  order,
  wrongAutoRemove
}: {
  kind: KnowledgeKind;
  sinceMs?: number | undefined;
  untilMs?: number | undefined;
  order?: ScopeOrder | undefined;
  wrongAutoRemove?: boolean | undefined;
}): JSX.Element {
  const navigate = useNavigate();
  const [items, setItems] = useState<Item[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [keyword, setKeyword] = useState('');
  const [debouncedKeyword, setDebouncedKeyword] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedKeyword(keyword), 300);
    return () => window.clearTimeout(timer);
  }, [keyword]);

  const load = useCallback(
    async (targetPage: number, append: boolean): Promise<void> => {
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;
      if (append) setLoadingMore(true);
      else setLoading(true);
      try {
        const keywordFilter = debouncedKeyword.trim() === '' ? undefined : debouncedKeyword.trim();
        const baseFilters = {
          knowledgeKind: kind,
          activitySinceMs: sinceMs,
          activityUntilMs: untilMs,
          keyword: keywordFilter
        };
        const filters =
          kind === 'wrong'
            ? { ...baseFilters, wrongOnly: true as const, wrongAutoRemove }
            : kind === 'favorite'
              ? { ...baseFilters, favoriteOnly: true as const }
              : { ...baseFilters, hasNote: true as const };
        const res = await invoke('question:list', {
          page: targetPage,
          pageSize: PAGE_SIZE,
          filters
        });
        if (seq !== requestSeqRef.current) return;
        const details = await Promise.all(
          res.items.map(async (summary) => {
            try {
              const detail = await invoke('question:detail', { id: summary.id });
              return { summary, detail } satisfies Item;
            } catch {
              return { summary, detail: null } satisfies Item;
            }
          })
        );
        if (seq !== requestSeqRef.current) return;
        setItems((prev) => {
          const base = append ? prev : [];
          const seen = new Set(
            base.map((item) => item.detail?.question.fingerprint ?? item.summary.id)
          );
          const fresh: Item[] = [];
          for (const item of details) {
            const key = item.detail?.question.fingerprint ?? item.summary.id;
            if (seen.has(key)) continue;
            seen.add(key);
            fresh.push(item);
          }
          return [...base, ...fresh];
        });
        setTotal(res.total);
        setPage(targetPage);
        setError(null);
      } catch (e) {
        if (seq === requestSeqRef.current) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (seq === requestSeqRef.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [kind, debouncedKeyword, sinceMs, untilMs, wrongAutoRemove]
  );

  useEffect(() => {
    void load(1, false);
  }, [load]);

  const startPractice = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await invoke('session:startByScope', {
        kind,
        sinceMs,
        untilMs,
        wrongAutoRemove: kind === 'wrong' ? wrongAutoRemove : undefined,
        order: kind === 'wrong' ? order : undefined
      });
      navigate(`/practice/${res.sessionId}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const hasMore = items.length < total;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative">
          <Search size={14} className="absolute left-2 top-2.5 text-slate-400" />
          <input
            className="input w-64 pl-7"
            placeholder="搜索题干 / 解析"
            maxLength={200}
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
          />
        </div>
        <span className="text-xs text-slate-400">
          {loading ? '统计中…' : `共 ${total} 道题`}
        </span>
        <button
          type="button"
          className="btn-outline ml-auto text-xs"
          disabled={busy || total === 0}
          onClick={() => void startPractice()}
        >
          {busy ? '组卷中…' : kind === 'wrong' ? '错题训练' : '开始练习全部'}
        </button>
      </div>

      {error !== null && (
        <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-300">
          {error}
        </div>
      )}

      {loading && items.length === 0 ? (
        <p className="py-10 text-center text-sm text-slate-500">加载中…</p>
      ) : items.length === 0 ? (
        <div className="card p-10 text-center text-sm text-slate-500">
          {EMPTY_HINTS[kind]}
          <div className="mt-4">
            <button type="button" className="btn-primary" onClick={() => navigate('/home')}>
              回首页去练习
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="space-y-3">
            {items.map((item) =>
              item.detail === null ? (
                <div key={item.summary.id} className="card p-4 text-sm text-slate-500">
                  题目加载失败：{item.summary.stem.slice(0, 60)}…
                </div>
              ) : (
                <QuestionReviewCard
                  key={item.summary.id}
                  question={item.detail.question}
                  records={item.detail.records}
                  noteId={item.detail.notes[0]?.id ?? null}
                  noteCount={item.detail.notes.length}
                />
              )
            )}
          </div>
          <div className="flex justify-center py-3">
            {hasMore ? (
              <button
                type="button"
                className="btn-outline text-xs"
                disabled={loadingMore}
                onClick={() => void load(page + 1, true)}
              >
                {loadingMore ? '加载中…' : `加载更多（${items.length}/${total}）`}
              </button>
            ) : (
              <span className="text-xs text-slate-400">已全部加载（共 {total} 题）</span>
            )}
          </div>
        </>
      )}
    </div>
  );
}
