/**
 * routes/WrongBookPage.tsx — 错题本（对标粉笔「我的错题 / 我的收藏 / 我的笔记」知识树）。
 *
 * 三个页签共用一棵知识点树：名称 | N 道 | 开始练习。统计与开练走同一条口径 SQL，
 * 「看到几道就练几道」；错题按每题最近一次作答判定，订正答对后自动移出。
 */
import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { KnowledgeTree, type KnowledgePracticeTarget } from '@renderer/components/catalog/KnowledgeTree';
import { invoke } from '@renderer/lib/ipc';
import { KNOWLEDGE_KIND_LABELS, type KnowledgeCountRow, type KnowledgeKind } from '@shared/types';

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

export function WrongBookPage(): JSX.Element {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const initial = searchParams.get('tab');
  const [kind, setKind] = useState<KnowledgeKind>(isKind(initial) ? initial : 'wrong');
  const [rows, setRows] = useState<KnowledgeCountRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (k: KnowledgeKind): Promise<void> => {
      setLoading(true);
      try {
        const res = await invoke('analytics:knowledgeCounts', { kind: k });
        setRows(res.rows);
        setError(null);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setLoading(false);
      }
    },
    []
  );

  useEffect(() => {
    void load(kind);
  }, [kind, load]);

  const switchTab = (k: KnowledgeKind): void => {
    setKind(k);
    setSearchParams({ tab: k }, { replace: true });
  };

  const start = async (target: KnowledgePracticeTarget): Promise<void> => {
    setError(null);
    try {
      const res = await invoke('session:startByScope', {
        kind,
        module: target.module,
        subModule: target.subModule === null ? undefined : target.subModule
      });
      navigate(`/practice/${res.sessionId}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const total = rows.reduce((s, r) => s + r.count, 0);
  const tab = TABS.find((t) => t.kind === kind) ?? TABS[0];
  const hint = tab !== undefined ? tab.hint : '';

  return (
    <div className="mx-auto max-w-5xl space-y-4 p-6">
      <header>
        <h1 className="text-2xl font-bold">错题本</h1>
        <p className="mt-1 text-sm text-slate-500">{hint}</p>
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

      {error !== null && (
        <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-300">
          {error}
        </div>
      )}

      {loading ? (
        <p className="py-10 text-center text-sm text-slate-500">加载中…</p>
      ) : rows.length === 0 ? (
        <div className="card p-10 text-center text-sm text-slate-500">
          {HINTS[kind]}
          <div className="mt-4">
            <button type="button" className="btn-primary" onClick={() => navigate('/home')}>
              回首页去练习
            </button>
          </div>
        </div>
      ) : (
        <section className="px-4 py-2">
          <KnowledgeTree counts={rows} actionLabel="开始练习" onPractice={(t) => void start(t)} />
        </section>
      )}
    </div>
  );
}
