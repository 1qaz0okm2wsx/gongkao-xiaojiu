/**
 * routes/PapersPage.tsx — 历年试卷（对标粉笔题库「历年试卷」）。
 *
 * 按题目来源（source = 年份 + 地区 + 试卷名）聚合成一张张试卷：
 * 顶部「推荐 / 国考 / 省考 …」分类胶囊（客户端归类，不改后端），
 * 行内展示 难度 / 题量 / 做过几次 / 最高分，右侧是状态胶囊与「开始练习 / 继续做题 / 查看报告」。
 * 整卷开练不抽样、不洗牌，按行测模块顺序排列；同卷可反复练习，历史记录保留。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ChevronLeft, ChevronRight, FileText, Play, Search, X } from 'lucide-react';
import { invoke } from '@renderer/lib/ipc';
import { useSourceProgress } from '@renderer/lib/useSourceProgress';
import type {
  PaperDetail,
  PaperSourceSummary,
  Question,
  SourceLibraryPaper
} from '@shared/types';
import { EXAM_MODULE_LABELS, EXAM_MODULES, QUESTION_TYPE_LABELS } from '@shared/types';

/** 历年试卷行：已入库来自数据库，未导入来自项目内源题库（并明确标记） */
type PaperRow = PaperSourceSummary & {
  sourceOnly?: boolean;
  sourcePaperId?: number;
  sourceStatus?: SourceLibraryPaper['status'];
  pdfAvailable?: boolean;
};

const PAGE_SIZE = 10;

/** 粉笔式分类：推荐 = 全部；其余由 source 名称在客户端归类 */
const CATEGORIES = ['推荐', '国考', '国考模拟', '省考', '省考模拟', '事业单位', '选调', '市考', '其他'] as const;
type PaperCategory = (typeof CATEGORIES)[number];
type SourceCategory = Exclude<PaperCategory, '推荐'>;

/**
 * source 归类规则（按优先级匹配，先判「模拟」再落到具体考试）：
 * 国考 / 国家公务员 → 国考（含模拟 → 国考模拟）；
 * 省考 / 联考 → 省考（含模拟 → 省考模拟）；
 * 事业单位 → 事业单位；选调 → 选调；市考 / 深圳市考 / 广州市考 → 市考；其余 → 其他。
 */
function categorize(source: string): SourceCategory {
  const mock = source.includes('模拟');
  if (source.includes('国考') || source.includes('国家公务员')) return mock ? '国考模拟' : '国考';
  if (source.includes('省考') || source.includes('联考')) return mock ? '省考模拟' : '省考';
  if (source.includes('事业单位')) return '事业单位';
  if (source.includes('选调')) return '选调';
  if (source.includes('市考') || source.includes('深圳市考') || source.includes('广州市考')) return '市考';
  return '其他';
}

type PaperStatus = 'new' | 'unfinished' | 'done';

const STATUS_META: Readonly<Record<PaperStatus, { label: string; cls: string }>> = {
  new: { label: '未完成', cls: 'bg-orange-50 text-orange-500 dark:bg-orange-900/30 dark:text-orange-300' },
  unfinished: { label: '进行中', cls: 'bg-blue-50 text-[#4775FE] dark:bg-blue-900/40 dark:text-blue-300' },
  done: { label: '已完成', cls: 'bg-slate-100 text-slate-500 dark:bg-slate-700 dark:text-slate-300' }
};

const MODULE_ORDER_TEXT = EXAM_MODULES.map((m) => EXAM_MODULE_LABELS[m]).join(' → ');

function yearOf(p: PaperSourceSummary): number | null {
  if (p.year !== null) return p.year;
  const m = /^(\d{4})/.exec(p.source);
  return m !== null ? Number(m[1]) : null;
}

function sourceToPaperRow(paper: SourceLibraryPaper): PaperRow {
  return {
    id: paper.id,
    source: paper.source,
    year: paper.year,
    region: paper.region,
    examType: paper.group,
    variant: paper.variant,
    difficulty: paper.difficulty,
    questionCount: paper.questionCount,
    // 未导入前不展示图片题数（导入后由数据库真实统计，不预估）
    imageQuestionCount: 0,
    chapters: paper.chapters,
    pdfFile: paper.pdfFile,
    avgDifficulty: paper.difficulty,
    moduleCounts: {},
    attempts: 0,
    finishedAttempts: 0,
    bestScore: null,
    lastSessionId: null,
    lastFinished: false,
    sourceOnly: true,
    sourcePaperId: paper.paperId,
    sourceStatus: paper.status,
    pdfAvailable: paper.pdfAvailable
  };
}

function answerText(question: Question): string {
  const answer = question.correctAnswer;
  const raw = typeof answer === 'string' ? answer : answer.join('、');
  if (question.type === 'true_false') {
    const v = String(raw).trim().toLowerCase();
    if (['true', '对', '正确', 'a'].includes(v)) return '对';
    if (['false', '错', '错误', 'b'].includes(v)) return '错';
  }
  return raw;
}

export function PapersPage(): JSX.Element {
  const navigate = useNavigate();
  const [papers, setPapers] = useState<PaperRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [category, setCategory] = useState<PaperCategory>('推荐');
  const [region, setRegion] = useState<string>('全部');
  const [year, setYear] = useState<number | 'all'>('all');
  const [keyword, setKeyword] = useState('');
  const [page, setPage] = useState(1);
  const [busySource, setBusySource] = useState<string | null>(null);
  // 背题模式：整卷直接展示答案与解析，不判分、不记录作答
  const [studyMode, setStudyMode] = useState(false);
  const [detail, setDetail] = useState<PaperDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [preview, setPreview] = useState<Question | null>(null);
  const [pdfMessage, setPdfMessage] = useState<string | null>(null);
  const [scope, setScope] = useState<{ total: number; imported: number } | null>(null);
  const importProgress = useSourceProgress();

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const [dbRes, libRes] = await Promise.all([
        invoke('paper:listSources', {}).catch(() => null),
        invoke('source:library', {}).catch(() => null)
      ]);
      const dbPapers: PaperRow[] = Array.isArray(dbRes?.papers) ? dbRes.papers : [];
      const overview =
        libRes !== null && typeof libRes === 'object' && Array.isArray(libRes.papers)
          ? libRes
          : null;
      if (overview !== null) {
        setScope({ total: overview.totalPapers, imported: overview.importedPapers });
      } else {
        setScope(null);
      }

      const sourceById = new Map((overview?.papers ?? []).map((paper) => [paper.id, paper]));
      const dbIds = new Set(dbPapers.map((paper) => paper.id));
      const dbSources = new Set(dbPapers.map((paper) => paper.source));
      const importedRows: PaperRow[] = dbPapers.map((paper) => {
        const sourcePaper = sourceById.get(paper.id);
        return {
          ...paper,
          sourceStatus: sourcePaper?.status ?? 'imported',
          pdfAvailable:
            sourcePaper?.pdfAvailable ??
            (paper.pdfFile !== null && paper.pdfFile.trim() !== '')
        };
      });
      // 地区试卷也进入「历年试卷」列表：未导入的明确标记为「未导入·可导入」，
      // 不参与题库题量/正确率统计；点击行时先按源 JSON 导入再开始。
      const extraRows: PaperRow[] = (overview?.papers ?? [])
        .filter((paper) => !paper.imported && !dbIds.has(paper.id) && !dbSources.has(paper.source))
        .map(sourceToPaperRow);
      setPapers([...importedRows, ...extraRows]);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setPapers([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const years = useMemo(
    () => [...new Set(papers.map(yearOf).filter((y): y is number => y !== null))].sort((a, b) => b - a),
    [papers]
  );
  const regions = useMemo(
    () =>
      [...new Set(papers.map((paper) => paper.region).filter((value) => value !== ''))].sort((a, b) =>
        a.localeCompare(b, 'zh-CN')
      ),
    [papers]
  );

  /** 各分类数量（推荐 = 全部）；空分类不展示，避免出现点了没结果的胶囊 */
  const categoryCounts = useMemo(() => {
    const map = new Map<PaperCategory, number>();
    for (const p of papers) {
      const c = categorize(p.source);
      map.set(c, (map.get(c) ?? 0) + 1);
    }
    map.set('推荐', papers.length);
    return map;
  }, [papers]);

  const categories = useMemo(
    () => CATEGORIES.filter((c) => c === '推荐' || (categoryCounts.get(c) ?? 0) > 0),
    [categoryCounts]
  );

  const visible = useMemo(() => {
    const k = keyword.trim().toLowerCase();
    return papers.filter((p) => {
      if (category !== '推荐' && categorize(p.source) !== category) return false;
      if (region !== '全部' && p.region !== region) return false;
      if (year !== 'all' && yearOf(p) !== year) return false;
      if (k !== '' && !p.source.toLowerCase().includes(k)) return false;
      return true;
    });
  }, [papers, category, region, year, keyword]);

  const totalPages = Math.max(1, Math.ceil(visible.length / PAGE_SIZE));
  const pageItems = visible.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  const selectCategory = (c: PaperCategory): void => {
    setCategory(c);
    setPage(1);
  };

  const openDetail = async (paper: PaperRow): Promise<void> => {
    if (paper.id === '') return;
    setDetailLoading(true);
    setPdfMessage(null);
    setError(null);
    try {
      const paperId = await ensureImported(paper);
      const res = await invoke('paper:detail', { paperId });
      setDetail(res);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setDetailLoading(false);
    }
  };

  const openQuestion = async (questionId: string): Promise<void> => {
    try {
      const res = await invoke('question:detail', { id: questionId });
      setPreview(res.question);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const openPdf = async (): Promise<void> => {
    if (detail === null) return;
    const res = await invoke('paper:openPdf', { paperId: detail.paper.id });
    if (!res.opened) setPdfMessage(res.error ?? '打开 PDF 失败');
    else setPdfMessage(`已用系统默认阅读器打开：${res.path ?? ''}`);
  };

  const ensureImported = async (paper: PaperRow): Promise<string> => {
    if (paper.sourceOnly !== true) return paper.id;
    if (paper.sourcePaperId === undefined) throw new Error('缺少源卷 paperId，无法导入');
    const res = await invoke('source:importPapers', { paperIds: [paper.sourcePaperId] });
    if (res.failures.length > 0) {
      throw new Error(`${res.message}：${res.failures.map((f) => f.reason).join('；')}`);
    }
    await load();
    return paper.id;
  };

  const start = async (paper: PaperRow): Promise<void> => {
    const busyKey = paper.id !== '' ? paper.id : paper.source;
    setError(null);
    setBusySource(busyKey);
    try {
      const paperId = await ensureImported(paper);
      const res = await invoke('paper:startSource', {
        ...(paperId !== '' ? { paperId } : { source: paper.source }),
        studyMode
      });
      navigate(`/practice/${res.sessionId}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusySource(null);
    }
  };

  return (
    <div className="mx-auto max-w-6xl space-y-4 p-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold" title={`模块顺序：${MODULE_ORDER_TEXT}`}>
            历年试卷
          </h1>
          <p className="mt-1 text-sm text-slate-500">
            按题目来源整理成卷，整卷练习不抽样；做过几次、最高多少分都会记在这里。
          </p>
          {scope !== null && (
            <p className="mt-1 text-xs text-slate-400">
              当前已入库 {scope.imported} / 源数据 {scope.total} 套。
              {scope.total > scope.imported && (
                <>
                  其余 {scope.total - scope.imported} 套也列在下方（标记「未导入·源数据可用」），点击行会先导入再练习；
                  <button
                    type="button"
                    className="ml-1 text-[#4775FE] hover:underline"
                    onClick={() => navigate('/source-library')}
                  >
                    批量管理地区题库
                  </button>
                </>
              )}
            </p>
          )}
          {studyMode && (
            <p className="mt-1 text-xs text-blue-600 dark:text-blue-300">
              背题模式：整卷直接展示正确答案与解析，不记录作答、不影响正确率与错题本。
            </p>
          )}
        </div>
        <label
          className={`flex cursor-pointer items-center gap-2 rounded-full border px-3 py-1.5 text-sm transition-colors ${
            studyMode
              ? 'border-blue-500 bg-blue-50 font-medium text-blue-700 dark:border-blue-500 dark:bg-blue-900/40 dark:text-blue-300'
              : 'border-slate-300 text-slate-600 dark:border-slate-600 dark:text-slate-300'
          }`}
          title="开启后，开始练习将以背题模式打开：直接显示答案与解析，不记录作答"
        >
          <input
            type="checkbox"
            checked={studyMode}
            onChange={(e) => setStudyMode(e.target.checked)}
          />
          背题模式
        </label>
      </header>

      {error !== null && (
        <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-300">
          {error}
        </div>
      )}
      {busySource !== null && importProgress !== null && importProgress.questionsTotal > 0 && (
        <div className="rounded-md border border-blue-200 bg-blue-50 p-3 text-sm text-blue-700 dark:border-blue-800 dark:bg-blue-900/30 dark:text-blue-300" aria-live="polite">
          {importProgress.message} · 已处理 {importProgress.questionsProcessed}/{importProgress.questionsTotal} 题 ·{' '}
          {importProgress.questionsPerSecond === undefined
            ? '速度统计中…'
            : `${importProgress.questionsPerSecond.toFixed(1)} 题/秒`}{' '}
          · 已用 {Math.floor(importProgress.elapsedMs / 1000)} 秒
        </div>
      )}

      {/* 分类胶囊 + 年份 / 搜索 */}
      <section className="card overflow-hidden">
        <div className="flex flex-wrap items-center gap-1 px-4 py-3">
          {categories.map((c) => (
            <button
              key={c}
              type="button"
              onClick={() => selectCategory(c)}
              className={`rounded-full px-3 py-1 text-sm transition-colors ${
                category === c
                  ? 'bg-[#4775FE] font-medium text-white'
                  : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-700'
              }`}
            >
              {c}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 px-4 py-2.5 dark:border-slate-700/60">
          <select
            className="input w-32"
            aria-label="按地区筛选"
            value={region}
            onChange={(e) => {
              setRegion(e.target.value);
              setPage(1);
            }}
          >
            <option value="全部">全部地区</option>
            {regions.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
          <select
            className="input w-28"
            aria-label="按年份筛选"
            value={year === 'all' ? 'all' : String(year)}
            onChange={(e) => {
              const v = e.target.value;
              setYear(v === 'all' ? 'all' : Number(v));
              setPage(1);
            }}
          >
            <option value="all">全部年份</option>
            {years.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
          <div className="relative ml-auto">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              className="input w-56 pl-8"
              placeholder="搜索试卷名"
              value={keyword}
              onChange={(e) => {
                setKeyword(e.target.value);
                setPage(1);
              }}
            />
          </div>
          <span className="text-xs text-slate-400">共 {visible.length} 套</span>
        </div>
      </section>

      {loading ? (
        <p className="py-10 text-center text-sm text-slate-500">加载试卷…</p>
      ) : papers.length === 0 ? (
        <div className="card p-10 text-center text-sm text-slate-500">
          题库里还没有带「来源」的题目。导入时填写 source（如「2024 国考行测」）即可在这里成卷。
        </div>
      ) : pageItems.length === 0 ? (
        <div className="card p-10 text-center text-sm text-slate-500">当前筛选条件下没有试卷。</div>
      ) : (
        <ul className="card divide-y divide-slate-100 overflow-hidden dark:divide-slate-700/60">
          {pageItems.map((p) => {
            const sourceOnly = p.sourceOnly === true;
            const status: PaperStatus = sourceOnly
              ? 'new'
              : p.lastSessionId === null
                ? 'new'
                : p.lastFinished
                  ? 'done'
                  : 'unfinished';
            const unfinished = !sourceOnly && status === 'unfinished';
            const done = !sourceOnly && status === 'done';
            const rowTitle = sourceOnly
              ? '未导入的地区卷：点击先按源 JSON 导入，再开始练习'
              : '点击整行开始练习';
            const busyKey = p.id !== '' ? p.id : p.source;
            const startLabel = busySource === busyKey
              ? p.sourceOnly === true
                ? '导入中…'
                : '准备中…'
              : p.sourceOnly === true
                ? '导入并练习'
                : studyMode
                  ? p.attempts > 0
                    ? unfinished
                      ? '重新背题'
                      : '再背一次'
                    : '开始背题'
                  : p.attempts > 0
                    ? unfinished
                      ? '重新开始'
                      : '再做一次'
                    : '开始练习';
            const moduleText = EXAM_MODULES.filter((m) => (p.moduleCounts[m] ?? 0) > 0)
              .map((m) => `${EXAM_MODULE_LABELS[m]} ${p.moduleCounts[m] ?? 0}`)
              .join(' · ');
            const openPaper = (): void => {
              if (busySource === null) void start(p);
            };
            return (
              <li
                key={busyKey}
                title={rowTitle}
                onClick={openPaper}
                className="flex cursor-pointer items-center gap-4 px-5 py-4 transition-colors hover:bg-slate-50 dark:hover:bg-slate-700/40"
              >
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded bg-blue-50 text-[#4775FE] dark:bg-blue-900/40 dark:text-blue-300">
                  <Play size={13} fill="currentColor" />
                </span>
                <div className="min-w-0 flex-1">
                  <button
                    type="button"
                    className="block w-full truncate text-left text-sm font-medium text-slate-800 hover:text-[#4775FE] dark:text-slate-100 dark:hover:text-blue-300"
                    title={sourceOnly ? '未导入：点击导入后查看详情' : '查看试卷详情、章节与逐题答案/解析'}
                    onClick={(e) => {
                      e.stopPropagation();
                      void openDetail(p);
                    }}
                  >
                    {p.source}
                  </button>
                  <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-slate-500">
                    <span>难度 {(p.difficulty > 0 ? p.difficulty : p.avgDifficulty).toFixed(1)}</span>
                    <span className="text-slate-300 dark:text-slate-600">·</span>
                    <span>{p.questionCount} 题</span>
                    {p.variant !== '' && (
                      <>
                        <span className="text-slate-300 dark:text-slate-600">·</span>
                        <span>{p.variant}</span>
                      </>
                    )}
                    {!sourceOnly && (
                      <>
                        <span className="text-slate-300 dark:text-slate-600">·</span>
                        <span className={p.imageQuestionCount > 0 ? 'text-amber-600 dark:text-amber-300' : undefined}>
                          图片题 {p.imageQuestionCount}
                        </span>
                      </>
                    )}
                    {sourceOnly && (
                      <>
                        <span className="text-slate-300 dark:text-slate-600">·</span>
                        <span className="text-slate-400">图片题导入后统计</span>
                      </>
                    )}
                    {p.pdfAvailable === true && (
                      <>
                        <span className="text-slate-300 dark:text-slate-600">·</span>
                        <span className="text-emerald-600 dark:text-emerald-300">PDF 可用</span>
                      </>
                    )}
                    {!sourceOnly && (
                      <>
                        <span className="text-slate-300 dark:text-slate-600">·</span>
                        <span>完成 {p.finishedAttempts} 次</span>
                      </>
                    )}
                    {p.bestScore !== null && (
                      <>
                        <span className="text-slate-300 dark:text-slate-600">·</span>
                        <span>最高 {p.bestScore} 分</span>
                      </>
                    )}
                  </div>
                  {moduleText !== '' && (
                    <div className="mt-1 truncate text-[11px] text-slate-400" title={moduleText}>
                      {moduleText}
                    </div>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {unfinished && p.lastSessionId !== null && (
                    <button
                      type="button"
                      className="btn-primary"
                      onClick={(e) => {
                        e.stopPropagation();
                        navigate(`/practice/${p.lastSessionId ?? ''}`);
                      }}
                    >
                      继续做题
                    </button>
                  )}
                  {done && p.lastSessionId !== null && (
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={(e) => {
                        e.stopPropagation();
                        navigate(`/practice/${p.lastSessionId ?? ''}`);
                      }}
                    >
                      查看报告
                    </button>
                  )}
                  <button
                    type="button"
                    className={unfinished ? 'btn-outline' : 'btn-primary'}
                    disabled={busySource !== null || (sourceOnly && p.sourceStatus === 'missing')}
                    title={
                      sourceOnly
                        ? '这套地区卷已在源题库中，导入后即可整卷练习'
                        : studyMode
                          ? '以背题模式开始：直接查看答案与解析，不记录作答'
                          : '开始练习（判分并记录作答）'
                    }
                    onClick={(e) => {
                      e.stopPropagation();
                      void start(p);
                    }}
                  >
                    {startLabel}
                  </button>
                  {p.sourceStatus === 'partial' && (
                    <span className="shrink-0 rounded-full bg-amber-50 px-2.5 py-1 text-xs text-amber-700 dark:bg-amber-900/30 dark:text-amber-300">
                      已入库但缺题
                    </span>
                  )}
                  {sourceOnly && (
                    <span
                      className={`shrink-0 rounded-full px-2.5 py-1 text-xs ${
                        p.sourceStatus === 'missing'
                          ? 'bg-red-50 text-red-600 dark:bg-red-900/30 dark:text-red-300'
                          : 'bg-slate-100 text-slate-600 dark:bg-slate-700 dark:text-slate-300'
                      }`}
                    >
                      {p.sourceStatus === 'missing' ? '源文件缺失' : '未导入·源数据可用'}
                    </span>
                  )}
                  {!sourceOnly && (
                    <span
                      className={`shrink-0 rounded-full px-2.5 py-1 text-xs ${STATUS_META[status].cls}`}
                    >
                      {STATUS_META[status].label}
                    </span>
                  )}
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

      {detailLoading && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40">
          <div className="card px-5 py-4 text-sm text-slate-600">正在读取试卷详情并校验完整性…</div>
        </div>
      )}

      {detail !== null && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4"
          onClick={() => {
            setDetail(null);
            setPdfMessage(null);
          }}
        >
          <div
            className="flex h-[86vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl bg-white shadow-xl dark:bg-slate-800"
            onClick={(e) => e.stopPropagation()}
          >
            <header className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 p-4 dark:border-slate-700">
              <div className="min-w-0">
                <h2 className="truncate text-lg font-semibold">{detail.paper.source}</h2>
                <p className="mt-1 text-xs text-slate-500">
                  {detail.paper.region} · {detail.paper.year ?? '年份未知'} ·{' '}
                  {detail.paper.variant === '' ? detail.paper.examType : detail.paper.variant} · 难度{' '}
                  {(detail.paper.difficulty > 0 ? detail.paper.difficulty : detail.paper.avgDifficulty).toFixed(1)} ·{' '}
                  {detail.paper.questionCount} 题 · 图片题 {detail.paper.imageQuestionCount} · 完成{' '}
                  {detail.paper.finishedAttempts} 次（练习 {detail.paper.attempts} 次）
                </p>
                {detail.integrity.message !== null && (
                  <p className="mt-1 text-xs text-amber-600">{detail.integrity.message}</p>
                )}
                {pdfMessage !== null && <p className="mt-1 text-xs text-slate-500">{pdfMessage}</p>}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button type="button" className="btn-outline text-xs" onClick={() => void openPdf()}>
                  <FileText size={13} /> 原卷 PDF
                </button>
                <button
                  type="button"
                  className="btn-primary text-xs"
                  onClick={() => {
                    const paper = detail.paper;
                    setDetail(null);
                    void start(paper);
                  }}
                >
                  <Play size={13} /> 开始整卷练习
                </button>
                <button
                  type="button"
                  className="btn-ghost px-2 py-1"
                  onClick={() => {
                    setDetail(null);
                    setPdfMessage(null);
                  }}
                >
                  <X size={16} />
                </button>
              </div>
            </header>

            <div className="flex flex-wrap gap-2 border-b border-slate-100 px-4 py-2 text-xs dark:border-slate-700/60">
              {detail.paper.chapters.map((chapter, index) => (
                <span
                  key={`${chapter.name}-${index}`}
                  className="rounded-full bg-slate-100 px-2.5 py-1 text-slate-600 dark:bg-slate-700 dark:text-slate-300"
                >
                  {chapter.name} {chapter.questionCount} 题
                </span>
              ))}
              {detail.integrity.linked !== detail.integrity.expected && (
                <span className="rounded-full bg-amber-50 px-2.5 py-1 text-amber-700">
                  卷面 {detail.integrity.expected} 题 / 已关联 {detail.integrity.linked} 题
                </span>
              )}
            </div>

            <div className="flex-1 overflow-auto">
              <table className="w-full text-left text-sm">
                <thead className="sticky top-0 bg-slate-50 text-xs text-slate-500 dark:bg-slate-700">
                  <tr>
                    <th className="px-4 py-2 font-medium">卷面题号</th>
                    <th className="px-4 py-2 font-medium">章节</th>
                    <th className="px-4 py-2 font-medium">题目</th>
                    <th className="px-4 py-2 font-medium">状态</th>
                    <th className="px-4 py-2 font-medium">答案/解析</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.questions.map((question) => (
                    <tr
                      key={question.questionId}
                      className="border-t border-slate-100 hover:bg-slate-50 dark:border-slate-700/60 dark:hover:bg-slate-700/40"
                    >
                      <td className="px-4 py-2 text-xs text-slate-500">{question.questionNumber}</td>
                      <td className="px-4 py-2 text-xs text-slate-500">{question.sectionName}</td>
                      <td className="px-4 py-2">
                        <div className="max-w-xl text-sm text-slate-700 dark:text-slate-200">
                          {question.stem}
                        </div>
                        <div className="mt-0.5 text-[11px] text-slate-400">
                          {QUESTION_TYPE_LABELS[question.type]}
                          {question.hasImages ? ' · 含图' : ''}
                        </div>
                      </td>
                      <td className="px-4 py-2 text-xs">
                        {question.answered ? (
                          <span className={question.lastCorrect === true ? 'text-emerald-600' : question.lastCorrect === false ? 'text-red-500' : 'text-slate-500'}>
                            {question.lastCorrect === true ? '最近答对' : question.lastCorrect === false ? '最近答错' : '已作答'}
                          </span>
                        ) : (
                          <span className="text-slate-400">未做</span>
                        )}
                      </td>
                      <td className="px-4 py-2">
                        <button
                          type="button"
                          className="btn-ghost px-2 py-1 text-xs"
                          onClick={() => void openQuestion(question.questionId)}
                        >
                          查看
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {preview !== null && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/50 p-4"
          onClick={() => setPreview(null)}
        >
          <div
            className="max-h-[85vh] w-full max-w-3xl overflow-auto rounded-xl bg-white p-5 shadow-xl dark:bg-slate-800"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="text-xs text-slate-500">
                  {preview.source} · {QUESTION_TYPE_LABELS[preview.type]} · 难度 {preview.difficulty}
                </div>
                <h3 className="mt-1 text-base font-semibold">题目与解析</h3>
              </div>
              <button type="button" className="btn-ghost px-2 py-1" onClick={() => setPreview(null)}>
                <X size={16} />
              </button>
            </div>
            <div className="mt-4 whitespace-pre-wrap text-sm leading-6 text-slate-700 dark:text-slate-200">
              {preview.stem}
            </div>
            {preview.options !== null && (
              <ul className="mt-3 space-y-1 text-sm text-slate-600 dark:text-slate-300">
                {Object.entries(preview.options).map(([letter, text]) => (
                  <li key={letter}>
                    <span className="font-medium">{letter}.</span> {text}
                  </li>
                ))}
              </ul>
            )}
            <div className="mt-4 rounded-md bg-emerald-50 p-3 text-sm text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300">
              答案：{answerText(preview)}
            </div>
            <div className="mt-3 whitespace-pre-wrap text-sm leading-6 text-slate-600 dark:text-slate-300">
              <span className="font-medium">解析：</span>
              {preview.explanation}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
