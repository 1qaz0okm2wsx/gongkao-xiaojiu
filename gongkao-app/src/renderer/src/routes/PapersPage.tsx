/**
 * routes/PapersPage.tsx — 历年试卷（对标粉笔题库「历年试卷」）。
 *
 * 按题目来源（source = 年份 + 地区 + 试卷名）聚合成一张张试卷：
 * 行内展示 题量 / 平均难度 / 模块构成 / 做过几次 / 最高分，右侧是「开始练习 / 继续做题 / 查看报告」。
 * 整卷开练不抽样、不洗牌，按行测模块顺序排列；同卷可反复练习，历史记录保留。
 */
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ChevronLeft, ChevronRight, Play } from 'lucide-react';
import { invoke } from '@renderer/lib/ipc';
import type { ExamModule, PaperSourceSummary } from '@shared/types';
import { EXAM_MODULE_LABELS, EXAM_MODULES } from '@shared/types';

const PAGE_SIZE = 10;

function yearOf(p: PaperSourceSummary): number | null {
  if (p.year !== null) return p.year;
  const m = /^(\d{4})/.exec(p.source);
  return m !== null ? Number(m[1]) : null;
}

export function PapersPage(): JSX.Element {
  const navigate = useNavigate();
  const [papers, setPapers] = useState<PaperSourceSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [year, setYear] = useState<number | 'all'>('all');
  const [keyword, setKeyword] = useState('');
  const [page, setPage] = useState(1);
  const [busySource, setBusySource] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    invoke('paper:listSources', {})
      .then((res) => {
        if (!cancelled) setPapers(res.papers);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const years = useMemo(
    () => [...new Set(papers.map(yearOf).filter((y): y is number => y !== null))].sort((a, b) => b - a),
    [papers]
  );

  const visible = useMemo(() => {
    const k = keyword.trim().toLowerCase();
    return papers.filter((p) => {
      if (year !== 'all' && yearOf(p) !== year) return false;
      if (k !== '' && !p.source.toLowerCase().includes(k)) return false;
      return true;
    });
  }, [papers, year, keyword]);

  const totalPages = Math.max(1, Math.ceil(visible.length / PAGE_SIZE));
  const pageItems = visible.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  const start = async (source: string): Promise<void> => {
    setError(null);
    setBusySource(source);
    try {
      const res = await invoke('paper:startSource', { source });
      navigate(`/practice/${res.sessionId}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusySource(null);
    }
  };

  return (
    <div className="mx-auto max-w-6xl space-y-4 p-6">
      <header>
        <h1 className="text-2xl font-bold">历年试卷</h1>
        <p className="mt-1 text-sm text-slate-500">
          按题目来源整理成卷，整卷练习不抽样；做过几次、最高多少分都会记在这里。
        </p>
      </header>

      {error !== null && (
        <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-300">
          {error}
        </div>
      )}

      {/* 年份筛选 + 搜索 */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => {
            setYear('all');
            setPage(1);
          }}
          className={`chip px-3 py-1.5 ${year === 'all' ? 'border-[#4775FE] bg-blue-50 font-medium text-[#4775FE] dark:bg-blue-900/40' : 'border-slate-300 text-slate-600 dark:border-slate-600 dark:text-slate-300'}`}
        >
          全部年份
        </button>
        {years.map((y) => (
          <button
            key={y}
            type="button"
            onClick={() => {
              setYear(y);
              setPage(1);
            }}
            className={`chip px-3 py-1.5 ${year === y ? 'border-[#4775FE] bg-blue-50 font-medium text-[#4775FE] dark:bg-blue-900/40' : 'border-slate-300 text-slate-600 dark:border-slate-600 dark:text-slate-300'}`}
          >
            {y}
          </button>
        ))}
        <input
          className="input ml-auto w-56"
          placeholder="搜索试卷名"
          value={keyword}
          onChange={(e) => {
            setKeyword(e.target.value);
            setPage(1);
          }}
        />
      </div>

      <div className="text-xs text-slate-400">共 {visible.length} 套</div>

      {loading ? (
        <p className="py-10 text-center text-sm text-slate-500">加载试卷…</p>
      ) : papers.length === 0 ? (
        <div className="card p-10 text-center text-sm text-slate-500">
          题库里还没有带「来源」的题目。导入时填写 source（如「2024 国考行测」）即可在这里成卷。
        </div>
      ) : pageItems.length === 0 ? (
        <div className="card p-10 text-center text-sm text-slate-500">当前筛选条件下没有试卷。</div>
      ) : (
        <ul className="card divide-y divide-slate-100 dark:divide-slate-700/60">
          {pageItems.map((p) => {
            const done = p.lastSessionId !== null && p.lastFinished;
            const unfinished = p.lastSessionId !== null && !p.lastFinished;
            return (
              <li key={p.source} className="flex items-center gap-4 px-5 py-4 transition-colors hover:bg-slate-50 dark:hover:bg-slate-700/40">
                <Play size={16} className="shrink-0 text-[#4775FE]" />
                <div className="min-w-0 flex-1">
                  <button
                    type="button"
                    className="truncate text-left text-sm font-medium text-[#4775FE] hover:underline dark:text-blue-300"
                    onClick={() => void start(p.source)}
                  >
                    {p.source}
                  </button>
                  <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500">
                    <span>难度 {p.avgDifficulty.toFixed(1)}</span>
                    <span>{p.questionCount} 题</span>
                    <span className="text-slate-400">
                      {EXAM_MODULES.filter((m) => (p.moduleCounts[m] ?? 0) > 0)
                        .map((m) => `${EXAM_MODULE_LABELS[m]} ${p.moduleCounts[m] ?? 0}`)
                        .join(' · ')}
                    </span>
                  </div>
                </div>
                <div className="shrink-0 text-right text-xs text-slate-500">
                  {p.attempts > 0 && <div>做过 {p.attempts} 次</div>}
                  {p.bestScore !== null && <div className="mt-0.5">最高 {p.bestScore} 分</div>}
                </div>
                <div className="flex shrink-0 gap-2">
                  {unfinished && p.lastSessionId !== null && (
                    <button
                      type="button"
                      className="btn-primary"
                      onClick={() => navigate(`/practice/${p.lastSessionId ?? ''}`)}
                    >
                      继续做题
                    </button>
                  )}
                  {done && p.lastSessionId !== null && (
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => navigate(`/practice/${p.lastSessionId ?? ''}`)}
                    >
                      查看报告
                    </button>
                  )}
                  <button
                    type="button"
                    className={unfinished ? 'btn-outline' : 'btn-primary'}
                    disabled={busySource !== null}
                    onClick={() => void start(p.source)}
                  >
                    {busySource === p.source ? '准备中…' : p.attempts > 0 ? (unfinished ? '重新开始' : '再做一次') : '开始练习'}
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {totalPages > 1 && (
        <div className="flex items-center justify-center gap-2 text-sm">
          <button
            type="button"
            className="btn-ghost px-2 py-1"
            disabled={page <= 1}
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
            disabled={page >= totalPages}
            onClick={() => setPage((v) => Math.min(totalPages, v + 1))}
          >
            <ChevronRight size={14} />
          </button>
        </div>
      )}

      <p className="text-xs text-slate-400">
        模块顺序：{EXAM_MODULES.map((m: ExamModule) => EXAM_MODULE_LABELS[m]).join(' → ')}
      </p>
    </div>
  );
}
