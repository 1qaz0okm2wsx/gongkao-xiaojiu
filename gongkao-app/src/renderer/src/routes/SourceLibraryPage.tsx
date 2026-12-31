/**
 * routes/SourceLibraryPage.tsx — 地区题库（项目内 历年试卷/题库/ 源 JSON 与 PDF）。
 *
 * 关键口径：这里列的是「源数据是否具备」，不是「已经在题库里」。
 * 只有 sourceStatus=imported 的卷才会出现在「历年试卷」并可练习；
 * 其余显示为「可导入 / 部分缺题 / 源文件缺失」，不参与任何题量统计。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  FolderOpen,
  HardDriveDownload,
  RefreshCw,
  Search,
  ShieldCheck
} from 'lucide-react';
import { invoke } from '@renderer/lib/ipc';
import { useSourceProgress } from '@renderer/lib/useSourceProgress';
import { useReloadOnContentChange } from '@renderer/lib/contentRefresh';
import { confirmDialog } from '@renderer/components/common/confirm';
import type {
  SourceAuditResult,
  SourceImportResult,
  SourceLibraryOverview,
  SourceLibraryPaper
} from '@shared/types';

const STATUS_META: Record<
  SourceLibraryPaper['status'],
  { label: string; cls: string; icon: JSX.Element }
> = {
  imported: {
    label: '已入库可练习',
    cls: 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-300',
    icon: <CheckCircle2 size={12} />
  },
  partial: {
    label: '已入库但缺题',
    cls: 'border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-800 dark:bg-amber-900/30 dark:text-amber-300',
    icon: <AlertTriangle size={12} />
  },
  available: {
    label: '源数据已具备·未导入',
    cls: 'border-slate-200 bg-slate-50 text-slate-600 dark:border-slate-600 dark:bg-slate-700 dark:text-slate-300',
    icon: <Database size={12} />
  },
  missing: {
    label: '源文件缺失',
    cls: 'border-red-200 bg-red-50 text-red-600 dark:border-red-800 dark:bg-red-900/30 dark:text-red-300',
    icon: <AlertTriangle size={12} />
  }
};

function statusOf(paper: SourceLibraryPaper): SourceLibraryPaper['status'] {
  return paper.status;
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

export function SourceLibraryPage(): JSX.Element {
  const [overview, setOverview] = useState<SourceLibraryOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [indexMsg, setIndexMsg] = useState<string | null>(null);
  const [group, setGroup] = useState<string>('全部');
  const [region, setRegion] = useState<string>('全部');
  const [keyword, setKeyword] = useState('');
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
  /** 列表分批渲染：7,474 套一次性铺开会明显卡顿；用户可继续「显示更多」 */
  const [displayLimit, setDisplayLimit] = useState(300);
  const [busy, setBusy] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [cancellingImport, setCancellingImport] = useState(false);
  const [result, setResult] = useState<SourceImportResult | null>(null);
  const [audit, setAudit] = useState<SourceAuditResult | null>(null);
  const [rootInput, setRootInput] = useState('');
  const importProgress = useSourceProgress();
  // setState 是异步的：快速双击「导入所选」仍可能发出两次导入请求，用同步 ref 防重入
  const importingRef = useRef(false);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const data = await invoke('source:library', {});
      if (data !== null && typeof data === 'object' && Array.isArray(data.papers)) {
        setOverview(data);
        setRootInput(data.root ?? '');
        setError(null);
      } else {
        setOverview(null);
        setError('源题库接口返回结构异常');
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useReloadOnContentChange(load);

  const papers = useMemo(() => overview?.papers ?? [], [overview]);
  const visible = useMemo(() => {
    const k = keyword.trim().toLowerCase();
    return papers.filter((paper) => {
      if (group !== '全部' && paper.group !== group) return false;
      if (region !== '全部' && paper.region !== region) return false;
      if (k !== '' && !`${paper.source} ${paper.rawName}`.toLowerCase().includes(k)) return false;
      return true;
    });
  }, [papers, group, region, keyword]);

  // 换筛选条件时回到第一批，避免用户以为列表只剩几百套。
  useEffect(() => {
    setDisplayLimit(300);
  }, [group, region, keyword]);

  // 筛选变化时把「当前筛选外」的选择清掉：否则用户切到别的分组后点导入，
  // 会静默导入当前列表里看不到的试卷。
  useEffect(() => {
    const allowed = new Set(
      visible
        .filter(
          (paper) =>
            (paper.status === 'available' || paper.status === 'partial') && paper.jsonAvailable
        )
        .map((paper) => paper.paperId)
    );
    setSelected((prev) => {
      const next = new Set([...prev].filter((id) => allowed.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [visible]);

  const groups = useMemo(() => {
    const map = new Map<string, { total: number; imported: number }>();
    for (const paper of papers) {
      const entry = map.get(paper.group) ?? { total: 0, imported: 0 };
      entry.total += 1;
      if (paper.status === 'imported') entry.imported += 1;
      map.set(paper.group, entry);
    }
    return map;
  }, [papers]);

  const toggle = (paperId: number): void => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(paperId)) next.delete(paperId);
      else next.add(paperId);
      return next;
    });
  };

  const selectVisibleImportable = (): void => {
    setSelected(
      new Set(
        visible
          .filter(
            (paper) =>
              (paper.status === 'available' || paper.status === 'partial') && paper.jsonAvailable
          )
          .map((paper) => paper.paperId)
      )
    );
  };

  const importIds = async (ids: readonly number[]): Promise<void> => {
    if (ids.length === 0 || busy !== null || importing || importingRef.current) return;
    if (
      ids.length > 20 &&
      !(await confirmDialog({
        title: '导入多套试卷',
        message: `将导入 ${ids.length} 套卷。首次导入会下载这些卷的图片，可能需要几分钟。继续？`,
        confirmText: '继续导入'
      }))
    ) {
      return;
    }
    setBusy(`正在导入 ${ids.length} 套卷（含图片下载，请勿关闭应用）…`);
    importingRef.current = true;
    setImporting(true);
    setCancellingImport(false);
    setResult(null);
    setError(null);
    try {
      const res = await invoke('source:importPapers', { paperIds: [...ids] });
      setResult(res);
      setSelected(new Set());
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      importingRef.current = false;
      setImporting(false);
      setCancellingImport(false);
      setBusy(null);
    }
  };

  const cancelImport = async (): Promise<void> => {
    if (cancellingImport) return;
    setCancellingImport(true);
    try {
      await invoke('source:cancelImport', {});
    } catch (e) {
      setCancellingImport(false);
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const importSelected = (): Promise<void> => importIds([...selected]);

  const pickRoot = async (): Promise<void> => {
    if (busy !== null || importing) return;
    setBusy('正在检测源题库目录…');
    setError(null);
    try {
      const data = await invoke('source:pickRoot', {});
      setOverview(data);
      // 取消对话框时主进程返回 root=null：不要覆盖用户已输入的路径
      if (data.root !== null) setRootInput(data.root);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const applyRoot = async (): Promise<void> => {
    if (rootInput.trim() === '' || busy !== null || importing) return;
    setBusy('正在检测源题库目录…');
    setError(null);
    try {
      const data = await invoke('source:setRoot', { root: rootInput.trim() });
      setOverview(data);
      if (data.root !== null) setRootInput(data.root);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const refreshIndex = async (): Promise<void> => {
    if (busy !== null || importing) return;
    setBusy('正在建立题目索引（第一次会读取全部源 JSON，可能需要几十秒）…');
    setError(null);
    setIndexMsg(null);
    try {
      const res = await invoke('source:refreshIndex', {});
      setResult(null);
      await load();
      setAudit(null);
      // F19-27：不再用阻塞式弹窗，成功结果显示为行内提示
      setIndexMsg(`源索引建立完成：${res.indexed} 个题目 id`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const runAudit = async (): Promise<void> => {
    if (busy !== null || importing) return;
    if (
      !(await confirmDialog({
        title: '回源校验',
        message:
          '回源校验会扫描全库，并自动修复空题干 / 空解析 / 答案越界等字段（只按源 JSON 修复，不猜测内容）。\n\n确定继续吗？',
        confirmText: '开始校验'
      }))
    ) {
      return;
    }
    setBusy('正在回源校验数据库（只修复空题干/空解析/答案越界，不猜测内容）…');
    setError(null);
    try {
      const res = await invoke('source:audit', { repair: true });
      setAudit(res);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 overflow-auto">
      <div className="mx-auto max-w-6xl space-y-4 p-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-sm text-slate-500">
            这里显示项目内源 JSON / PDF 的真实覆盖情况。历年试卷会同时列出已入库卷和源数据可用的地区卷；
            未导入的卷明确标记「未导入·源数据可用」，导入后才计入题库题量、正确率与练习统计。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="btn-outline"
            disabled={busy !== null || importing}
            onClick={() => void pickRoot()}
          >
            <FolderOpen size={14} /> 选择源目录
          </button>
          <button
            type="button"
            className="btn-outline"
            disabled={busy !== null || importing}
            onClick={() => void refreshIndex()}
          >
            <RefreshCw size={14} /> 重建索引
          </button>
          <button
            type="button"
            className="btn-outline"
            disabled={busy !== null || importing}
            onClick={() => void runAudit()}
          >
            <ShieldCheck size={14} /> 回源校验
          </button>
        </div>
      </header>

      {error !== null && (
        <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-300">
          {error}
        </div>
      )}
      {indexMsg !== null && (
        <div
          role="status"
          className="rounded-md border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-700 dark:border-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-300"
        >
          {indexMsg}
        </div>
      )}
      {busy !== null && (
        <div className="rounded-md border border-blue-200 bg-blue-50 p-3 text-sm text-blue-700 dark:border-blue-800 dark:bg-blue-900/30 dark:text-blue-300">
          {busy}
        </div>
      )}
      {importing && importProgress !== null && importProgress.questionsTotal > 0 && (
        <section className="card space-y-2 p-4" aria-live="polite">
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span className="font-medium">{importProgress.message}</span>
            <span className="flex items-center gap-2 text-xs text-slate-500">
              第 {importProgress.paperIndex}/{importProgress.paperTotal} 套
              <button
                type="button"
                className="btn-ghost px-2 py-0.5 text-xs"
                disabled={cancellingImport}
                onClick={() => void cancelImport()}
              >
                {cancellingImport ? '取消中…' : '取消导入'}
              </button>
            </span>
          </div>
          <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-700">
            <div
              className="h-full rounded-full bg-[#4775FE] transition-all"
              style={{
                width: `${Math.min(
                  100,
                  Math.round(
                    (importProgress.questionsProcessed / Math.max(1, importProgress.questionsTotal)) * 100
                  )
                )}%`
              }}
            />
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-500">
            <span>
              已处理 {importProgress.questionsProcessed}/{importProgress.questionsTotal} 题
            </span>
            <span>新入库 {importProgress.questionsImported} 题</span>
            <span>跳过 {importProgress.questionsSkipped} 题</span>
            <span>
              实测速度{' '}
              {importProgress.questionsPerSecond === undefined
                ? '统计中…'
                : `${importProgress.questionsPerSecond.toFixed(1)} 题/秒`}
            </span>
            <span>已用 {Math.floor(importProgress.elapsedMs / 1000)} 秒</span>
          </div>
        </section>
      )}

      {overview !== null && !overview.available && (
        <section className="card space-y-3 p-4">
          <p className="text-sm text-slate-600 dark:text-slate-300">
            没有找到源题库目录。请选择包含 <code className="rounded bg-slate-100 px-1">catalog.json</code>{' '}
            的「历年试卷/题库」文件夹（通常位于项目 <code className="rounded bg-slate-100 px-1">gongkao-app/历年试卷/题库</code>）。
          </p>
          <div className="flex gap-2">
            <input
              className="input flex-1"
              placeholder="例如 C:\Users\...\公考小究\gongkao-app\历年试卷\题库"
              value={rootInput}
              onChange={(e) => setRootInput(e.target.value)}
            />
            <button type="button" className="btn-primary" onClick={() => void applyRoot()}>
              使用此目录
            </button>
          </div>
          {overview.root !== null && (
            <p className="text-xs text-slate-400">上次配置：{overview.root}（当前不可用）</p>
          )}
        </section>
      )}

      {overview !== null && overview.available && (
        <>
          <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="card p-4">
              <div className="text-xs text-slate-500">源数据</div>
              <div className="mt-1 text-2xl font-semibold">{overview.totalPapers} 套</div>
              <div className="mt-1 text-xs text-slate-400">
                {overview.totalQuestionSlots.toLocaleString()} 个题位 · 去重{' '}
                {overview.uniqueQuestions.toLocaleString()} 题
              </div>
            </div>
            <div className="card p-4">
              <div className="text-xs text-slate-500">已入库可直接练</div>
              <div className="mt-1 text-2xl font-semibold text-emerald-600">
                {overview.importedPapers} 套
              </div>
              <div className="mt-1 text-xs text-slate-400">
                其余 {overview.optionalPapers} 套为可选地区包
              </div>
            </div>
            <div className="card p-4">
              <div className="text-xs text-slate-500">源索引</div>
              <div className="mt-1 text-2xl font-semibold">
                {overview.indexedQuestions.toLocaleString()}
              </div>
              <div className="mt-1 text-xs text-slate-400">
                {overview.indexBuiltAt === null
                  ? '尚未建立（回源校验时自动建立）'
                  : `建立于 ${new Date(overview.indexBuiltAt).toLocaleString('zh-CN', { hour12: false })}`}
              </div>
            </div>
            <div className="card p-4">
              <div className="text-xs text-slate-500">源目录</div>
              <div className="mt-1 truncate text-sm font-medium" title={overview.root ?? ''}>
                {overview.root}
              </div>
              <div className="mt-1 text-xs text-slate-400">catalog.json 已识别</div>
            </div>
          </section>

          <section className="card space-y-3 p-4">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setGroup('全部')}
                className={`chip px-3 py-1 ${group === '全部' ? 'border-[#4775FE] bg-blue-50 text-[#4775FE]' : 'border-slate-300 text-slate-600'}`}
              >
                全部
              </button>
              {[...groups.entries()].map(([name, entry]) => (
                <button
                  key={name}
                  type="button"
                  onClick={() => setGroup(name)}
                  className={`chip px-3 py-1 ${group === name ? 'border-[#4775FE] bg-blue-50 text-[#4775FE]' : 'border-slate-300 text-slate-600'}`}
                >
                  {name}
                  <span className="ml-1 text-[10px] text-slate-400">
                    {entry.imported}/{entry.total}
                  </span>
                </button>
              ))}
              <select
                className="input ml-auto w-36"
                value={region}
                onChange={(e) => setRegion(e.target.value)}
              >
                <option value="全部">全部地区</option>
                {overview.regions.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
              <div className="relative">
                <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
                <input
                  className="input w-56 pl-8"
                  placeholder="搜索卷名"
                  value={keyword}
                  onChange={(e) => setKeyword(e.target.value)}
                />
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <button type="button" className="btn-outline" onClick={selectVisibleImportable}>
                选中当前可导入
              </button>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => setSelected(new Set())}
                disabled={selected.size === 0}
              >
                清空选择
              </button>
              <span className="text-xs text-slate-400">已选 {selected.size} 套</span>
              <button
                type="button"
                className="btn-primary ml-auto"
                disabled={selected.size === 0 || busy !== null}
                onClick={() => void importSelected()}
              >
                <HardDriveDownload size={14} /> 导入所选
              </button>
            </div>
            <p className="text-xs text-slate-400">
              共 {visible.length} 套；已入库 {overview.importedPapers} 套。未导入的卷不参与题库题量、专题统计或练习。
            </p>
          </section>

          {result !== null && (
            <section className="card space-y-2 p-4">
              <div className="flex items-start justify-between gap-2">
                <div className="text-sm font-medium">{result.message}</div>
                <button
                  type="button"
                  className="btn-ghost shrink-0 px-2 py-0.5 text-xs"
                  onClick={() => setResult(null)}
                >
                  清空结果
                </button>
              </div>
              {result.failures.length > 0 && (
                <ul className="max-h-56 space-y-1 overflow-auto text-xs text-red-600">
                  {result.failures.map((failure) => (
                    <li key={`${failure.paperId}-${failure.questionId ?? ''}`}>
                      {failure.source}
                      {failure.questionId !== undefined ? ` · 题目 ${failure.questionId}` : ''}：{failure.reason}
                    </li>
                  ))}
                </ul>
              )}
              {result.warnings.length > 0 && (
                <ul className="max-h-40 space-y-1 overflow-auto text-xs text-amber-600">
                  {result.warnings.map((warning, index) => (
                    <li key={`${index}-${warning}`}>{warning}</li>
                  ))}
                </ul>
              )}
            </section>
          )}

          {audit !== null && (
            <section className="card space-y-2 p-4">
              <div className="flex items-start justify-between gap-2">
                <div className="text-sm font-medium">{audit.message}</div>
                <button
                  type="button"
                  className="btn-ghost shrink-0 px-2 py-0.5 text-xs"
                  onClick={() => setAudit(null)}
                >
                  清空校验结果
                </button>
              </div>
              {audit.details.length > 0 && (
                <ul className="max-h-56 space-y-1 overflow-auto text-xs text-slate-500">
                  {audit.details.slice(0, 50).map((detail, index) => (
                    <li key={`${detail.questionId}-${detail.field}-${index}`}>
                      {detail.status === 'repaired' ? '已修复' : '未解决'} · 题目 {detail.questionId} ·{' '}
                      {repairFieldLabel(detail.field)}：{detail.message ?? '已按源 JSON 修复'}
                      {detail.sourceFile !== null && <span className="text-slate-400"> · 源文件 {detail.sourceFile}</span>}
                      <span className="text-slate-400"> · {formatRepairAt(detail.repairedAt)}</span>
                      {(detail.before !== '' || detail.after !== '') && (
                        <span
                          className="text-slate-400"
                          title={`修复前：${detail.before}\n修复后：${detail.after}`}
                        >
                          {' '}· 内容差异 {detail.before.length} → {detail.after.length} 字符
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}

          <ul className="card divide-y divide-slate-100 overflow-hidden dark:divide-slate-700/60">
            {visible.slice(0, displayLimit).map((paper) => {
              const meta = STATUS_META[statusOf(paper)];
              const importable =
                (paper.status === 'available' || paper.status === 'partial') && paper.jsonAvailable;
              return (
                <li key={paper.paperId} className="flex items-center gap-3 px-4 py-3">
                  <input
                    type="checkbox"
                    checked={selected.has(paper.paperId)}
                    disabled={!importable}
                    onChange={() => toggle(paper.paperId)}
                    aria-label={`选择 ${paper.source}`}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium">{paper.source}</div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500">
                      <span>{paper.region}</span>
                      <span>·</span>
                      <span>{paper.year}</span>
                      <span>·</span>
                      <span>{paper.questionCount} 题</span>
                      <span>·</span>
                      <span>难度 {paper.difficulty.toFixed(1)}</span>
                    </div>
                  </div>
                  <span className={`shrink-0 rounded-full border px-2 py-0.5 text-xs ${meta.cls}`}>
                    <span className="mr-1 inline-flex align-[-1px]">{meta.icon}</span>
                    {meta.label}
                    {paper.status === 'partial' && `（${paper.linkedCount}/${paper.questionCount}）`}
                  </span>
                  <button
                    type="button"
                    className="btn-outline shrink-0 text-xs"
                    disabled={!importable || busy !== null}
                    onClick={() => {
                      void importIds([paper.paperId]);
                    }}
                  >
                    {paper.status === 'partial' ? '补回缺题' : '导入'}
                  </button>
                </li>
              );
            })}
          </ul>
          {visible.length > displayLimit && (
            <div className="flex flex-col items-center gap-2 py-2">
              <p className="text-xs text-slate-400">
                已显示 {displayLimit} / {visible.length} 套；继续「显示更多」或缩小筛选范围。
              </p>
              <button
                type="button"
                className="btn-outline text-xs"
                onClick={() => setDisplayLimit((limit) => limit + 300)}
              >
                显示更多（+300）
              </button>
            </div>
          )}
        </>
      )}

      {loading && <p className="py-10 text-center text-sm text-slate-500">正在读取源题库目录…</p>}
      </div>
      </div>
    </div>
  );
}
