/**
 * routes/EssayPage.tsx — 申论作答页（提示词 8）：
 * 草稿纸 Tab（debounce 2s 自动保存为版本快照）+ 作答 Tab（材料高亮、字数统计、AI 评估）+ 版本历史。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { invoke } from '@renderer/lib/ipc';
import { MarkdownView } from '@renderer/components/common/MarkdownView';
import { countEssayWords } from '@shared/text';
import type { EssayDraftMeta, MaterialHighlightRange, Question } from '@shared/types';
import { ArrowLeft, Check, GitCompare, History, Highlighter, Sparkles, X } from 'lucide-react';
import { diffLines, diffStats } from '@renderer/lib/textDiff';

function MaterialPane({
  material,
  highlights,
  onAddHighlight
}: {
  material: string;
  highlights: MaterialHighlightRange[];
  onAddHighlight: (range: MaterialHighlightRange) => void;
}): JSX.Element {
  const paragraphs = material.split(/\n+/);

  const handleMouseUp = (paragraphIndex: number): void => {
    const selection = window.getSelection();
    if (selection === null || selection.isCollapsed) return;
    // 仅支持单段落内的高亮（跨段落降级为逐段手动标注）
    const range = selection.getRangeAt(0);
    const container = range.startContainer.parentElement;
    if (container === null) return;
    const paraText = paragraphs[paragraphIndex] ?? '';
    const selected = selection.toString();
    const start = paraText.indexOf(selected);
    if (start === -1 || selected.length === 0) return;
    onAddHighlight({ paragraphIndex, start, end: start + selected.length });
    selection.removeAllRanges();
  };

  const renderParagraph = (text: string, paragraphIndex: number): JSX.Element => {
    const ranges = highlights
      .filter((h) => h.paragraphIndex === paragraphIndex)
      .sort((a, b) => a.start - b.start);
    const parts: Array<{ text: string; highlighted: boolean }> = [];
    let cursor = 0;
    for (const r of ranges) {
      if (r.start > cursor) parts.push({ text: text.slice(cursor, r.start), highlighted: false });
      parts.push({ text: text.slice(r.start, Math.min(r.end, text.length)), highlighted: true });
      cursor = Math.max(cursor, r.end);
    }
    if (cursor < text.length) parts.push({ text: text.slice(cursor), highlighted: false });

    return (
      <p
        className="mb-2 leading-7"
        onMouseUp={() => handleMouseUp(paragraphIndex)}
      >
        {parts.map((p, i) =>
          p.highlighted ? (
            <mark key={i}>{p.text}</mark>
          ) : (
            <span key={i}>{p.text}</span>
          )
        )}
      </p>
    );
  };

  return (
    <div className="material-highlight text-sm text-slate-700 dark:text-slate-300">
      {paragraphs.map((p, i) => (
        <div key={i}>{renderParagraph(p, i)}</div>
      ))}
      <p className="mt-3 text-xs text-slate-400">
        <Highlighter size={12} className="mr-1 inline" />
        选中材料文字即可高亮标注；再次选中可继续添加。
      </p>
    </div>
  );
}

export function EssayPage(): JSX.Element {
  const { questionId } = useParams<{ questionId: string }>();
  const navigate = useNavigate();
  const [question, setQuestion] = useState<Question | null>(null);
  const [tab, setTab] = useState<'draft' | 'answer'>('draft');
  const [draftText, setDraftText] = useState('');
  const [drafts, setDrafts] = useState<EssayDraftMeta[]>([]);
  const [highlights, setHighlights] = useState<MaterialHighlightRange[]>([]);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiMessage, setAiMessage] = useState<string | null>(null);
  const [savedTip, setSavedTip] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const saveTimer = useRef<number | null>(null);
  const currentDraftId = useRef<string | null>(null);

  useEffect(() => {
    const load = async (): Promise<void> => {
      if (questionId === undefined) return;
      try {
        const detail = await invoke('question:detail', { id: questionId });
        setQuestion(detail.question);
        const draftList = await invoke('essay:listDrafts', { questionId });
        setDrafts(draftList.drafts);
        const latest = draftList.drafts[0];
        if (latest !== undefined) {
          const full = await invoke('essay:getDraft', { id: latest.id });
          setDraftText(full.draft.draftContent);
          currentDraftId.current = full.draft.id;
          setFeedback(full.draft.aiFeedback);
        }
        const hl = await invoke('essay:getHighlights', { questionId });
        setHighlights(hl.highlights);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    };
    void load();
  }, [questionId]);

  const refreshDrafts = useCallback(async (): Promise<void> => {
    if (questionId === undefined) return;
    const list = await invoke('essay:listDrafts', { questionId });
    setDrafts(list.drafts);
  }, [questionId]);

  // 版本对比：拉取历史版本全文，与当前编辑器内容逐行 diff
  const [diffDraft, setDiffDraft] = useState<{ oldText: string; createdAt: number } | null>(null);
  const openDiff = async (draftId: string): Promise<void> => {
    try {
      const full = await invoke('essay:getDraft', { id: draftId });
      setDiffDraft({ oldText: full.draft.draftContent, createdAt: full.draft.createdAt });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  // 草稿自动保存（debounce 2s，写入 essay_drafts 版本快照）
  useEffect(() => {
    if (questionId === undefined || draftText === '') return;
    if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(async () => {
      try {
        const res = await invoke('essay:saveDraft', {
          questionId,
          draftContent: draftText,
          selfAssessmentScore: undefined
        });
        currentDraftId.current = res.draftId;
        setSavedTip(true);
        setTimeout(() => setSavedTip(false), 1200);
        await refreshDrafts();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    }, 2000);
    return () => {
      if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
    };
  }, [draftText, questionId, refreshDrafts]);

  const addHighlight = async (range: MaterialHighlightRange): Promise<void> => {
    if (questionId === undefined) return;
    const next = [...highlights, range];
    setHighlights(next);
    try {
      await invoke('essay:saveHighlights', { questionId, highlights: next });
    } catch (e) {
      setHighlights(highlights); // 保存失败回滚本地乐观更新
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const restoreVersion = async (id: string): Promise<void> => {
    // 当前内容 2 秒内会自动保存为版本，但恢复仍是显式覆盖操作，加确认防误触
    if (!window.confirm('恢复该版本将替换当前编辑器内容（当前内容已自动保存为版本，可在历史中找回）？')) {
      return;
    }
    try {
      const full = await invoke('essay:getDraft', { id });
      setDraftText(full.draft.draftContent);
      setFeedback(full.draft.aiFeedback);
      currentDraftId.current = full.draft.id;
    } catch (e) {
      setError(`版本已不存在（可能被级联清理）：${e instanceof Error ? e.message : String(e)}`);
      void refreshDrafts();
    }
  };

  const evaluate = async (): Promise<void> => {
    // 防抖窗口内点评估：先立即落一版再评估，避免误提示"请先写内容"
    if (currentDraftId.current === null && draftText.trim() !== '' && questionId !== undefined) {
      try {
        const saved = await invoke('essay:saveDraft', {
          questionId,
          draftContent: draftText,
          selfAssessmentScore: undefined
        });
        currentDraftId.current = saved.draftId;
        await refreshDrafts();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
    }
    if (currentDraftId.current === null) {
      setAiMessage('请先写一些内容（自动保存后即可评估）');
      return;
    }
    setAiBusy(true);
    setAiMessage(null);
    try {
      const res = await invoke('essay:evaluate', { id: currentDraftId.current });
      if (res.ok) {
        setFeedback(res.markdown);
      } else {
        setAiMessage(res.error ?? 'AI 评估不可用');
      }
    } catch (e) {
      setAiMessage(e instanceof Error ? e.message : String(e));
    } finally {
      setAiBusy(false);
    }
  };

  const wordCount = countEssayWords(draftText);

  return (
    <div className="mx-auto max-w-6xl space-y-4 p-6">
      <div className="flex items-center gap-3">
        <button type="button" className="btn-ghost" onClick={() => navigate(-1)}>
          <ArrowLeft size={16} />
        </button>
        <h1 className="text-lg font-semibold">{question?.stem.slice(0, 60) ?? '申论作答'}…</h1>
        <div className="ml-auto flex items-center gap-2 text-sm">
          <span className="text-slate-500">字数：{wordCount}</span>
          <span className="text-xs text-green-600">{savedTip ? '已自动保存 ✓' : ''}</span>
        </div>
      </div>

      {error !== null && <div className="text-sm text-red-600">{error}</div>}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* 材料（如有） */}
        {question?.material !== null && question?.material !== undefined && (
          <div className="card p-4">
            <h2 className="mb-2 text-sm font-semibold">给定材料</h2>
            <MaterialPane material={question.material} highlights={highlights} onAddHighlight={(r) => void addHighlight(r)} />
          </div>
        )}

        {/* 作答区 */}
        <div className={`card flex flex-col p-4 ${question?.material ? '' : 'lg:col-span-1'}`}>
          <div className="mb-2 flex gap-2 text-xs">
            {(
              [
                ['draft', '草稿纸'],
                ['answer', '作答']
              ] as Array<['draft' | 'answer', string]>
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`chip ${tab === key ? 'border-blue-500 text-blue-600' : 'border-slate-300'}`}
                onClick={() => setTab(key)}
              >
                {label}
              </button>
            ))}
            <span className="ml-auto text-slate-400">草稿 2 秒自动保存为版本</span>
          </div>
          <textarea
            className="input min-h-[320px] w-full flex-1 leading-7"
            placeholder={tab === 'draft' ? '列提纲、写草稿…（自动保存版本历史）' : '正式作答…'}
            value={draftText}
            onChange={(e) => setDraftText(e.target.value)}
          />

          <div className="mt-3 flex items-center gap-2">
            <button type="button" className="btn-outline text-xs" disabled={aiBusy} onClick={() => void evaluate()}>
              <Sparkles size={13} className={aiBusy ? 'animate-pulse' : ''} />
              {aiBusy ? 'AI 评估中…' : 'AI 评估'}
            </button>
            <span className="text-xs text-slate-400">分维度反馈：立意 / 结构 / 论证 / 语言</span>
          </div>
          {aiMessage !== null && <p className="mt-1 text-xs text-amber-600">{aiMessage}</p>}
        </div>
      </div>

      {/* AI 反馈 */}
      {feedback !== null && (
        <div className="card p-4">
          <h2 className="mb-2 flex items-center gap-1 text-sm font-semibold">
            <Check size={14} className="text-green-600" /> AI 评估反馈
          </h2>
          <MarkdownView content={feedback} className="text-sm" />
        </div>
      )}

      {/* 版本历史 */}
      <div className="card p-4">
        <h2 className="mb-2 flex items-center gap-1 text-sm font-semibold">
          <History size={14} /> 版本历史（{drafts.length}）
        </h2>
        <ul className="grid grid-cols-2 gap-2 text-xs md:grid-cols-5">
          {drafts.slice(0, 15).map((d) => (
            <li key={d.id} className="flex gap-1">
              <button
                type="button"
                onClick={() => void restoreVersion(d.id)}
                className={`min-w-0 flex-1 rounded border px-2 py-1.5 text-left ${
                  d.id === currentDraftId.current
                    ? 'border-blue-400 bg-blue-50 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300'
                    : 'border-slate-200 hover:border-blue-300 dark:border-slate-600'
                }`}
              >
                <div>{new Date(d.createdAt).toLocaleString('zh-CN', { hour12: false })}</div>
                <div className="text-slate-400">{d.contentLength} 字{d.hasAiFeedback ? ' · 已评估' : ''}</div>
              </button>
              <button
                type="button"
                title="与当前编辑器内容逐行对比"
                className="shrink-0 rounded border border-slate-200 px-1.5 text-slate-500 hover:border-blue-300 hover:text-blue-600 dark:border-slate-600"
                onClick={() => void openDiff(d.id)}
              >
                <GitCompare size={13} />
              </button>
            </li>
          ))}
          {drafts.length === 0 && <li className="text-slate-400">还没有版本快照</li>}
        </ul>
      </div>

      {/* 版本对比弹窗：左为历史版本视角（del=旧有今无，add=新增/改后） */}
      {diffDraft !== null && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => setDiffDraft(null)}>
          <div
            className="flex max-h-[85vh] w-full max-w-3xl flex-col rounded-lg bg-white p-4 shadow-xl dark:bg-slate-800"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-2 flex items-center justify-between text-sm">
              <span className="font-semibold">
                版本对比 · {new Date(diffDraft.createdAt).toLocaleString('zh-CN', { hour12: false })} → 当前
              </span>
              <button type="button" onClick={() => setDiffDraft(null)} aria-label="关闭对比">
                <X size={16} />
              </button>
            </div>
            {(() => {
              const lines = diffLines(diffDraft.oldText, draftText);
              const { added, removed } = diffStats(lines);
              return (
                <>
                  <div className="mb-2 text-xs text-slate-400">
                    相对当前内容：新增 <span className="text-green-600">+{added}</span> 行 · 删除{' '}
                    <span className="text-red-600">-{removed}</span> 行（红=旧版内容，绿=当前内容）
                  </div>
                  <div className="min-h-0 flex-1 overflow-auto rounded border border-slate-200 font-mono text-xs dark:border-slate-600">
                    {lines.map((line, idx) => (
                      <div
                        key={idx}
                        className={`px-2 py-0.5 ${
                          line.type === 'add'
                            ? 'bg-green-50 text-green-800 dark:bg-green-900/30 dark:text-green-300'
                            : line.type === 'del'
                              ? 'bg-red-50 text-red-700 line-through decoration-red-300 dark:bg-red-900/30 dark:text-red-300'
                              : ''
                        }`}
                      >
                        <span className="mr-1 inline-block w-4 select-none text-slate-400">
                          {line.type === 'add' ? '+' : line.type === 'del' ? '−' : ' '}
                        </span>
                        {line.text === '' ? ' ' : line.text}
                      </div>
                    ))}
                  </div>
                </>
              );
            })()}
          </div>
        </div>
      )}
    </div>
  );
}
