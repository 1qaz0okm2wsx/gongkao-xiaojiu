/**
 * routes/ImportWizard.tsx — 导入向导（提示词 3）：
 * 选择文件 → 预览前 5 条 → CSV 列映射 → 查重策略 → 分批入库（进度事件推送）。
 */
import { useEffect, useState } from 'react';
import { invoke, onEvent } from '@renderer/lib/ipc';
import type { ImportParseResult, ImportProgress, ImportSummary } from '@shared/types';
import type { StandardField } from '@main/services/csv';
import type { ImportStrategy } from '@shared/types';
import { X } from 'lucide-react';

const STRATEGY_LABELS: Record<ImportStrategy, string> = {
  skip: '跳过重复题',
  overwrite: '覆盖重复题',
  keep: '作为新题保留'
};

const STANDARD_FIELDS: StandardField[] = [
  'type',
  'stem',
  'option_a',
  'option_b',
  'option_c',
  'option_d',
  'option_e',
  'option_f',
  'correct_answer',
  'explanation',
  'module',
  'sub_module',
  'difficulty',
  'source',
  'year',
  'cognitive_level',
  'material',
  'group_id',
  'tags'
];

export function ImportWizard({ onClose, onDone }: { onClose: () => void; onDone: () => void | Promise<void> }): JSX.Element {
  const [step, setStep] = useState<'choose' | 'review' | 'progress' | 'result'>('choose');
  // parsed 只含预览（前 50 条）+ 总数 + 暂存令牌；完整数据在主进程暂存区，渲染层不持有
  const [parsed, setParsed] = useState<ImportParseResult | null>(null);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [strategy, setStrategy] = useState<ImportStrategy>('skip');
  const [progress, setProgress] = useState<ImportProgress | null>(null);
  const [summary, setSummary] = useState<ImportSummary | null>(null);
  const [error, setError] = useState<string | null>(null);

  // 导入进度事件（StrictMode 下 useEffect 卸载时清理监听，防泄漏）
  useEffect(() => {
    const cleanup = onEvent('import:progress', (payload) => {
      setProgress(payload);
    });
    return cleanup;
  }, []);

  const pickFile = async (kind: 'json' | 'csv'): Promise<void> => {
    setError(null);
    try {
      const res = await invoke('dialog:openFile', {
        title: kind === 'json' ? '选择 JSON 题库文件' : '选择 CSV 题库文件',
        extensions: [kind]
      });
      if (res.path === null) return;
      // 文件内容由主进程读取并暂存（stagingToken），渲染层只接收预览
      const result = await invoke('import:parseFile', { path: res.path });
      setParsed(result);
      if (result.suggestedMapping !== null) setMapping(result.suggestedMapping);
      setStep('review');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  /** CSV 列映射调整后：主进程按新映射重解析，刷新预览（令牌不变） */
  const refreshPreview = async (): Promise<void> => {
    if (parsed === null) return;
    setError(null);
    try {
      const result = await invoke('import:remapCsv', { stagingToken: parsed.stagingToken, mapping });
      setParsed(result);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const execute = async (): Promise<void> => {
    if (parsed === null) return;
    setStep('progress');
    setProgress({
      phase: 'parsing',
      processed: 0,
      total: parsed.totalCount,
      batch: 0,
      totalBatches: 0
    });
    try {
      const summaryRes = await invoke('import:execute', {
        stagingToken: parsed.stagingToken,
        strategy,
        ...(parsed.format === 'csv' ? { mapping } : {})
      });
      setSummary(summaryRes);
      setStep('result');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setStep('review');
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div
        className="card flex max-h-[92vh] w-[760px] max-w-full flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3 dark:border-slate-700">
          <h3 className="font-semibold">导入题目</h3>
          <button type="button" className="btn-ghost" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="flex-1 overflow-auto p-4">
          {error !== null && (
            <div className="mb-3 rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-300">
              {error}
            </div>
          )}

          {step === 'choose' && (
            <div className="space-y-4">
              <p className="text-sm text-slate-500">
                支持 JSON（首选，结构见 README 的 QuestionImportDto）与 CSV 批量导入。
                大文件将按每批 200 条分批入库，进度实时推送。
              </p>
              <div className="flex gap-3">
                <button type="button" className="btn-primary" onClick={() => void pickFile('json')}>
                  选择 JSON 文件
                </button>
                <button type="button" className="btn-primary" onClick={() => void pickFile('csv')}>
                  选择 CSV 文件
                </button>
              </div>
            </div>
          )}

          {step === 'review' && parsed !== null && (
            <div className="space-y-4">
              <div className="text-sm text-slate-500">
                解析完成：共 {parsed.totalCount} 条可导入（预览前 {parsed.rows.length} 条），
                {parsed.parseErrors.length} 条解析错误。
                {parsed.parseErrors.length > 0 && (
                  <ul className="mt-1 max-h-24 overflow-auto text-xs text-red-600">
                    {parsed.parseErrors.slice(0, 10).map((e) => (
                      <li key={e.index}>
                        第 {e.index + 1} 条：{e.reason}
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {/* 预览前 5 条 */}
              <div>
                <div className="mb-1 text-xs font-semibold text-slate-400">预览前 5 条</div>
                <ul className="space-y-1 text-sm">
                  {parsed.rows.slice(0, 5).map((r, i) => (
                    <li key={i} className="truncate rounded bg-slate-50 px-2 py-1 dark:bg-slate-700">
                      [{r.type}] {r.stem.slice(0, 60)} · {r.module}
                    </li>
                  ))}
                </ul>
              </div>

              {/* CSV 列映射 */}
              {parsed.format === 'csv' && parsed.csvColumns.length > 0 && (
                <div>
                  <div className="mb-1 flex items-center justify-between">
                    <span className="text-xs font-semibold text-slate-400">CSV 列映射</span>
                    <button type="button" className="btn-ghost text-xs" onClick={() => void refreshPreview()}>
                      应用映射并刷新预览
                    </button>
                  </div>
                  <div className="grid grid-cols-2 gap-2 md:grid-cols-3">
                    {parsed.csvColumns.map((col) => (
                      <div key={col} className="flex items-center gap-1 text-xs">
                        <span className="w-24 truncate" title={col}>
                          {col}
                        </span>
                        <select
                          className="input flex-1 py-1"
                          value={mapping[col] ?? ''}
                          onChange={(e) => setMapping((m) => ({ ...m, [col]: e.target.value }))}
                        >
                          <option value="">忽略</option>
                          {STANDARD_FIELDS.map((f) => (
                            <option key={f} value={f}>
                              {f}
                            </option>
                          ))}
                        </select>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* 查重策略 */}
              <div>
                <div className="mb-1 text-xs font-semibold text-slate-400">重复题处理策略（按题干指纹查重）</div>
                <div className="flex gap-2">
                  {(Object.keys(STRATEGY_LABELS) as ImportStrategy[]).map((s) => (
                    <label key={s} className={`chip ${strategy === s ? 'border-blue-500 text-blue-600' : 'border-slate-300'}`}>
                      <input
                        type="radio"
                        name="strategy"
                        className="mr-1"
                        checked={strategy === s}
                        onChange={() => setStrategy(s)}
                      />
                      {STRATEGY_LABELS[s]}
                    </label>
                  ))}
                </div>
              </div>
            </div>
          )}

          {step === 'progress' && progress !== null && (
            <div className="space-y-3 py-6">
              <div className="text-sm">
                {progress.phase === 'done' ? '完成' : '导入中…'} — {progress.processed}/{progress.total}（批次{' '}
                {progress.batch}/{progress.totalBatches}）
              </div>
              <div className="h-3 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700">
                <div
                  className="h-full bg-blue-600 transition-all"
                  style={{
                    width: `${progress.total > 0 ? Math.round((progress.processed / progress.total) * 100) : 0}%`
                  }}
                />
              </div>
            </div>
          )}

          {step === 'result' && summary !== null && (
            <div className="space-y-3">
              <h4 className="font-medium">导入完成</h4>
              <ul className="grid grid-cols-2 gap-2 text-sm md:grid-cols-4">
                <li className="rounded bg-green-50 p-3 text-green-700 dark:bg-green-900/30 dark:text-green-300">
                  新入库 {summary.imported}
                </li>
                <li className="rounded bg-blue-50 p-3 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300">
                  覆盖 {summary.overwritten}
                </li>
                <li className="rounded bg-slate-100 p-3 dark:bg-slate-700">跳过 {summary.skipped}</li>
                <li className="rounded bg-amber-50 p-3 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300">
                  保留为新题 {summary.kept}
                </li>
              </ul>
              {summary.failed.length > 0 && (
                <div className="rounded border border-red-200 p-3 text-xs text-red-600 dark:border-red-800">
                  失败 {summary.failed.length} 条：
                  <ul className="mt-1 max-h-28 overflow-auto">
                    {summary.failed.slice(0, 15).map((f) => (
                      <li key={f.index}>
                        第 {f.index + 1} 条：{f.reason}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2 border-t border-slate-200 px-4 py-3 dark:border-slate-700">
          {step === 'review' && (
            <>
              <button type="button" className="btn-ghost" onClick={() => setStep('choose')}>
                上一步
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={parsed !== null && parsed.totalCount === 0}
                onClick={() => void execute()}
              >
                确认导入 {parsed?.totalCount ?? 0} 条
              </button>
            </>
          )}
          {step === 'result' && (
            <button
              type="button"
              className="btn-primary"
              onClick={async () => {
                await onDone();
                onClose();
              }}
            >
              完成
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
