/**
 * routes/EssayPage.tsx — 申论作答页（提示词 8）：
 * 草稿纸 Tab（独立草稿，2 秒 debounce 暂存 app_kv，不生成版本/不参与 AI 评估）+
 * 作答 Tab（正式作答，自动保存版本快照、材料高亮、字数统计、AI 评估）+ 版本历史。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { registerFlush } from '@renderer/lib/flushRegistry';
import { invoke } from '@renderer/lib/ipc';
import { MarkdownView } from '@renderer/components/common/MarkdownView';
import { countEssayWords, summarizeStem } from '@shared/text';
import type { EssayDraftMeta, MaterialHighlightRange, Question } from '@shared/types';
import { ArrowLeft, Check, ChevronDown, ChevronRight, GitCompare, History, Highlighter, Sparkles, X } from 'lucide-react';
import { diffLines, diffStats } from '@renderer/lib/textDiff';
import { parseSelfScore } from '@renderer/lib/goalProgress';
import { useFocusTrap } from '@renderer/lib/focusTrap';
import { confirmDialog } from '@renderer/components/common/confirm';

const SCRATCH_KEY_PREFIX = 'essay:scratch:';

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
  // F19-2：材料段落折叠（按段落收起/展开，全部折叠/展开）
  const [collapsed, setCollapsed] = useState<Set<number>>(() => new Set());
  const toggleParagraph = (index: number): void => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };
  const allCollapsed = paragraphs.length > 0 && paragraphs.every((_, i) => collapsed.has(i));
  const toggleAll = (): void => {
    setCollapsed(allCollapsed ? new Set() : new Set(paragraphs.map((_, i) => i)));
  };
  // 材料可能内嵌图片（data URI）。纯文本渲染会把整段 base64 当正文展示，
  // 且无法选中高亮；含图材料改走 Markdown 渲染器，保证图片可见、无 base64 文本。
  const hasEmbeddedImages = /!\[[^\]]*\]\(|data:image\/|<img\b/i.test(material);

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
      {hasEmbeddedImages ? (
        <MarkdownView content={material} className="text-sm" />
      ) : (
        <>
          <div className="mb-2 flex items-center justify-end">
            <button
              type="button"
              className="rounded px-2 py-0.5 text-[11px] text-slate-400 hover:bg-slate-100 hover:text-blue-600 dark:hover:bg-slate-700"
              onClick={toggleAll}
            >
              {allCollapsed ? '展开全部段落' : '折叠全部段落'}
            </button>
          </div>
          {paragraphs.map((p, i) => {
            const isCollapsed = collapsed.has(i);
            return (
              <div key={i} className="group relative">
                <button
                  type="button"
                  className="absolute right-0 top-0 z-10 rounded px-1 py-0.5 text-[11px] text-slate-400 opacity-70 hover:bg-slate-100 hover:text-blue-600 group-hover:opacity-100 dark:hover:bg-slate-700"
                  aria-label={isCollapsed ? `展开第 ${i + 1} 段` : `折叠第 ${i + 1} 段`}
                  onClick={() => toggleParagraph(i)}
                >
                  {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                </button>
                {isCollapsed ? (
                  <p className="mb-2 pr-6 leading-7 text-slate-500 dark:text-slate-400">
                    {p.slice(0, 60)}
                    {p.length > 60 ? '…' : ''}
                    <span className="ml-1 text-xs text-slate-400">
                      （第 {i + 1} 段已折叠，共 {p.length} 字，点右侧箭头展开）
                    </span>
                  </p>
                ) : (
                  <div className="pr-5">{renderParagraph(p, i)}</div>
                )}
              </div>
            );
          })}
        </>
      )}
      <p className="mt-3 text-xs text-slate-400">
        <Highlighter size={12} className="mr-1 inline" />
        {hasEmbeddedImages
          ? '材料含图片，已按原样显示；图片段落暂不支持文字高亮。'
          : '选中材料文字即可高亮标注；再次选中可继续添加；段落右侧箭头可折叠/展开该段。'}
      </p>
    </div>
  );
}

export function EssayPage(): JSX.Element {
  const { questionId } = useParams<{ questionId: string }>();
  const navigate = useNavigate();
  const [question, setQuestion] = useState<Question | null>(null);
  const [tab, setTab] = useState<'draft' | 'answer'>('answer');
  /** 作答正文（落 essay_drafts，生成版本快照、供 AI 评估） */
  const [draftText, setDraftText] = useState('');
  /** F19-1：草稿纸（独立的内容，只暂存 app_kv `essay:scratch:<questionId>`，不计入版本历史/不参与 AI 评估） */
  const [scratchText, setScratchText] = useState('');
  /** F-7：申论自评分数输入（0–100；空 = 不评），随草稿一起落库 self_assessment_score */
  const [selfScoreInput, setSelfScoreInput] = useState('');
  const selfScore = parseSelfScore(selfScoreInput);
  const [drafts, setDrafts] = useState<EssayDraftMeta[]>([]);
  const [highlights, setHighlights] = useState<MaterialHighlightRange[]>([]);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiMessage, setAiMessage] = useState<string | null>(null);
  const [savedTip, setSavedTip] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** 草稿加载完成前禁用编辑：否则旧草稿响应会覆盖用户刚输入的内容 */
  const [hydrated, setHydrated] = useState(false);
  const saveTimer = useRef<number | null>(null);
  const currentDraftId = useRef<string | null>(null);
  // 最近一次成功落库的正文 / 自评分数：用于区分「刚打开还没改」和「用户真的改了」，
  // 避免打开已有草稿后 2 秒又生成一条内容相同的重复版本。
  const lastSavedRef = useRef('');
  const lastSavedScoreRef = useRef<number | null>(null);
  const draftTextRef = useRef('');
  const scratchTextRef = useRef('');
  const scratchSavedRef = useRef('');
  const scratchTimer = useRef<number | null>(null);
  const selfScoreInputRef = useRef('');
  selfScoreInputRef.current = selfScoreInput;
  scratchTextRef.current = scratchText;
  // 题目代次：切换 questionId 后，旧题的加载/保存响应必须丢弃，不能写进新题。
  const questionEpochRef = useRef(0);
  const questionIdRef = useRef<string | undefined>(questionId);
  useEffect(() => {
    draftTextRef.current = draftText;
  }, [draftText]);

  useEffect(() => {
    const epoch = questionEpochRef.current + 1;
    questionEpochRef.current = epoch;
    // 同一组件内直接切题（旧题 -> 新题）时，先把旧题防抖窗口内的输入落库。
    const previousQuestionId = questionIdRef.current;
    const previousText = draftTextRef.current;
    const previousScore = parseSelfScore(selfScoreInputRef.current);
    if (
      previousQuestionId !== undefined &&
      previousQuestionId !== questionId &&
      (previousText !== lastSavedRef.current || previousScore !== lastSavedScoreRef.current)
    ) {
      void invoke('essay:saveDraft', {
        questionId: previousQuestionId,
        draftContent: previousText,
        selfAssessmentScore: previousScore ?? undefined
      }).catch(() => undefined);
    }
    const previousScratch = scratchTextRef.current;
    if (
      previousQuestionId !== undefined &&
      previousQuestionId !== questionId &&
      previousScratch !== scratchSavedRef.current
    ) {
      void invoke('settings:set', {
        key: `${SCRATCH_KEY_PREFIX}${previousQuestionId}`,
        value: previousScratch
      }).catch(() => undefined);
    }
    questionIdRef.current = questionId;

    setQuestion(null);
    setDraftText('');
    setScratchText('');
    setSelfScoreInput('');
    setDrafts([]);
    setHighlights([]);
    setFeedback(null);
    setAiMessage(null);
    setError(null);
    setDiffDraft(null);
    setHydrated(false);
    setSavedTip(false);
    lastSavedRef.current = '';
    lastSavedScoreRef.current = null;
    scratchSavedRef.current = '';
    currentDraftId.current = null;

    const load = async (): Promise<void> => {
      if (questionId === undefined) {
        setHydrated(true);
        return;
      }
      try {
        const detail = await invoke('question:detail', { id: questionId });
        if (epoch !== questionEpochRef.current) return;
        setQuestion(detail.question);
        const draftList = await invoke('essay:listDrafts', { questionId });
        if (epoch !== questionEpochRef.current) return;
        setDrafts(draftList.drafts);
        const latest = draftList.drafts[0];
        if (latest !== undefined) {
          const full = await invoke('essay:getDraft', { id: latest.id });
          if (epoch !== questionEpochRef.current) return;
          setDraftText(full.draft.draftContent);
          lastSavedRef.current = full.draft.draftContent;
          lastSavedScoreRef.current = full.draft.selfAssessmentScore;
          setSelfScoreInput(
            full.draft.selfAssessmentScore === null ? '' : String(full.draft.selfAssessmentScore)
          );
          currentDraftId.current = full.draft.id;
          setFeedback(full.draft.aiFeedback);
        }
        const hl = await invoke('essay:getHighlights', { questionId });
        if (epoch !== questionEpochRef.current) return;
        setHighlights(hl.highlights);
        const scratch = await invoke('settings:get', { key: `${SCRATCH_KEY_PREFIX}${questionId}` });
        if (epoch !== questionEpochRef.current) return;
        const scratchValue = scratch.value ?? '';
        setScratchText(scratchValue);
        scratchSavedRef.current = scratchValue;
      } catch (e) {
        if (epoch === questionEpochRef.current) {
          setError(e instanceof Error ? e.message : String(e));
        }
      } finally {
        if (epoch === questionEpochRef.current) setHydrated(true);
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
  const diffDialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(diffDraft !== null, diffDialogRef);
  const openDiff = async (draftId: string): Promise<void> => {
    const epoch = questionEpochRef.current;
    try {
      const full = await invoke('essay:getDraft', { id: draftId });
      if (epoch !== questionEpochRef.current) return;
      setDiffDraft({ oldText: full.draft.draftContent, createdAt: full.draft.createdAt });
    } catch (e) {
      if (epoch === questionEpochRef.current) {
        setError(e instanceof Error ? e.message : String(e));
      }
    }
  };

  // 草稿自动保存（debounce 2s，写入 essay_drafts 版本快照）
  useEffect(() => {
    if (!hydrated || questionId === undefined) return;
    if (draftText === lastSavedRef.current && selfScore === lastSavedScoreRef.current) return;
    if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
    const epoch = questionEpochRef.current;
    saveTimer.current = window.setTimeout(async () => {
      try {
        const res = await invoke('essay:saveDraft', {
          questionId,
          draftContent: draftText,
          selfAssessmentScore: selfScore ?? undefined
        });
        // 保存期间切题：旧题响应不能改写新题状态
        if (epoch !== questionEpochRef.current) return;
        lastSavedRef.current = draftText;
        lastSavedScoreRef.current = selfScore;
        currentDraftId.current = res.draftId;
        setSavedTip(true);
        setTimeout(() => setSavedTip(false), 1200);
        await refreshDrafts();
      } catch (e) {
        if (epoch === questionEpochRef.current) {
          setError(e instanceof Error ? e.message : String(e));
        }
      }
    }, 2000);
    return () => {
      if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
    };
  }, [draftText, selfScore, questionId, refreshDrafts, hydrated]);

  // F19-1：草稿纸自动暂存（debounce 2s → app_kv `essay:scratch:<questionId>`，不生成版本快照）
  useEffect(() => {
    if (!hydrated || questionId === undefined) return;
    if (scratchText === scratchSavedRef.current) return;
    if (scratchTimer.current !== null) window.clearTimeout(scratchTimer.current);
    const epoch = questionEpochRef.current;
    scratchTimer.current = window.setTimeout(async () => {
      try {
        await invoke('settings:set', {
          key: `${SCRATCH_KEY_PREFIX}${questionId}`,
          value: scratchText
        });
        if (epoch !== questionEpochRef.current) return;
        scratchSavedRef.current = scratchText;
      } catch (e) {
        if (epoch === questionEpochRef.current) {
          setError(e instanceof Error ? e.message : String(e));
        }
      }
    }, 2000);
    return () => {
      if (scratchTimer.current !== null) window.clearTimeout(scratchTimer.current);
    };
  }, [scratchText, questionId, hydrated]);

  // 卸载/切页时把防抖窗口内最后几秒的输入落库（否则用户点返回会丢最后一段）
  useEffect(
    () => () => {
      const qid = questionIdRef.current;
      if (qid === undefined) return;
      const text = draftTextRef.current;
      const score = parseSelfScore(selfScoreInputRef.current);
      if (text !== lastSavedRef.current || score !== lastSavedScoreRef.current) {
        void invoke('essay:saveDraft', {
          questionId: qid,
          draftContent: text,
          selfAssessmentScore: score ?? undefined
        }).catch(() => undefined);
      }
      const scratch = scratchTextRef.current;
      if (scratch !== scratchSavedRef.current) {
        void invoke('settings:set', { key: `${SCRATCH_KEY_PREFIX}${qid}`, value: scratch }).catch(
          () => undefined
        );
      }
    },
    []
  );

  // 关闭应用前主进程会调用 flush 桥：把 2 秒防抖窗口内的草稿立即落库。
  useEffect(
    () =>
      registerFlush(async () => {
        const qid = questionIdRef.current;
        if (qid === undefined) return;
        const text = draftTextRef.current;
        const score = parseSelfScore(selfScoreInputRef.current);
        if (text !== lastSavedRef.current || score !== lastSavedScoreRef.current) {
          await invoke('essay:saveDraft', {
            questionId: qid,
            draftContent: text,
            selfAssessmentScore: score ?? undefined
          });
          lastSavedRef.current = text;
          lastSavedScoreRef.current = score;
        }
        const scratch = scratchTextRef.current;
        if (scratch !== scratchSavedRef.current) {
          await invoke('settings:set', { key: `${SCRATCH_KEY_PREFIX}${qid}`, value: scratch });
          scratchSavedRef.current = scratch;
        }
      }),
    []
  );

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
    if (
      !(await confirmDialog({
        title: '恢复历史版本',
        message: '恢复该版本将替换当前编辑器内容（当前内容已自动保存为版本，可在历史中找回）？',
        confirmText: '恢复'
      }))
    ) {
      return;
    }
    try {
      const epoch = questionEpochRef.current;
      const full = await invoke('essay:getDraft', { id });
      if (epoch !== questionEpochRef.current) return;
      setDraftText(full.draft.draftContent);
      setTab('answer'); // 恢复的是作答版本，切到「作答」页让用户直接看到被替换的内容
      setFeedback(full.draft.aiFeedback);
      currentDraftId.current = full.draft.id;
    } catch (e) {
      setError(`版本已不存在（可能被级联清理）：${e instanceof Error ? e.message : String(e)}`);
      void refreshDrafts();
    }
  };

  const evaluate = async (): Promise<void> => {
    if (questionId === undefined) return;
    if (!hydrated) {
      setAiMessage('草稿还在加载，请稍候再评估');
      return;
    }
    if (draftText.trim() === '') {
      setAiMessage(
        scratchText.trim() !== ''
          ? '请先在「作答」页写正式作答再评估（草稿纸内容不参与 AI 评估）'
          : '请先在「作答」页写一些内容（自动保存后即可评估）'
      );
      return;
    }
    const epoch = questionEpochRef.current;
    // 评估前总是先把当前文本落一版：否则已有旧草稿时，修改后 2 秒内点评估
    // 会拿旧草稿去评，反馈与当前内容不符。
    try {
      if (
        currentDraftId.current === null ||
        draftText !== lastSavedRef.current ||
        selfScore !== lastSavedScoreRef.current
      ) {
        const saved = await invoke('essay:saveDraft', {
          questionId,
          draftContent: draftText,
          selfAssessmentScore: selfScore ?? undefined
        });
        if (epoch !== questionEpochRef.current) return;
        lastSavedRef.current = draftText;
        lastSavedScoreRef.current = selfScore;
        currentDraftId.current = saved.draftId;
        await refreshDrafts();
        if (epoch !== questionEpochRef.current) return;
      }
    } catch (e) {
      if (epoch === questionEpochRef.current) {
        setError(e instanceof Error ? e.message : String(e));
      }
      return;
    }
    const draftId = currentDraftId.current;
    if (draftId === null) {
      setAiMessage('请先写一些内容（自动保存后即可评估）');
      return;
    }
    setAiBusy(true);
    setAiMessage(null);
    try {
      const res = await invoke('essay:evaluate', { id: draftId });
      if (epoch !== questionEpochRef.current) return;
      if (res.ok) {
        setFeedback(res.markdown);
        // P2-60：重新评估会另存旧反馈版本并写入新反馈，刷新版本列表让「已评估」标记同步
        void refreshDrafts();
      } else {
        setAiMessage(res.error ?? 'AI 评估不可用');
      }
    } catch (e) {
      if (epoch === questionEpochRef.current) {
        setAiMessage(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (epoch === questionEpochRef.current) setAiBusy(false);
    }
  };

  const wordCount = countEssayWords(tab === 'draft' ? scratchText : draftText);

  // 版本对比结果缓存：每次输入都重算 diff 会在大段作答上卡死（textDiff 内部还有规模兜底）
  const diffView = useMemo(() => {
    if (diffDraft === null) return null;
    const lines = diffLines(diffDraft.oldText, draftText);
    return { lines, ...diffStats(lines) };
  }, [diffDraft, draftText]);

  return (
    <div className="mx-auto max-w-6xl space-y-4 p-6">
      <div className="flex items-center gap-3">
        <button type="button" className="btn-ghost" onClick={() => navigate(-1)}>
          <ArrowLeft size={16} />
        </button>
        <h1 className="text-lg font-semibold">{question !== null ? `${summarizeStem(question.stem).slice(0, 60)}…` : '申论作答'}</h1>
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
            <span className="ml-auto text-slate-400">
              {tab === 'draft'
                ? '草稿纸 2 秒自动暂存（不生成版本快照，不参与 AI 评估）'
                : '作答 2 秒自动保存为版本'}
            </span>
          </div>
          <textarea
            className="input min-h-[320px] w-full flex-1 leading-7"
            placeholder={
              !hydrated
                ? '正在加载历史草稿…'
                : tab === 'draft'
                  ? '列提纲、打草稿…（独立暂存，不计入版本历史）'
                  : '正式作答…（自动保存版本，AI 评估以此为准）'
            }
            aria-label={tab === 'draft' ? '草稿纸' : '作答'}
            value={tab === 'draft' ? scratchText : draftText}
            disabled={!hydrated}
            onChange={(e) =>
              tab === 'draft' ? setScratchText(e.target.value) : setDraftText(e.target.value)
            }
          />

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button type="button" className="btn-outline text-xs" disabled={aiBusy} onClick={() => void evaluate()}>
              <Sparkles size={13} className={aiBusy ? 'animate-pulse' : ''} />
              {aiBusy ? 'AI 评估中…' : 'AI 评估'}
            </button>
            <span className="text-xs text-slate-400">分维度反馈：立意 / 结构 / 论证 / 语言</span>
            {/* F-7：申论自评（0–100）随草稿保存到 self_assessment_score，版本历史可见 */}
            <label className="ml-auto flex items-center gap-1 text-xs text-slate-500 dark:text-slate-400">
              自评
              <input
                className="input w-16 py-1 text-center text-xs"
                type="number"
                min={0}
                max={100}
                step={1}
                placeholder="0-100"
                aria-label="自评分数"
                value={selfScoreInput}
                disabled={!hydrated}
                onChange={(e) => setSelfScoreInput(e.target.value)}
              />
              分
            </label>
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
                <div className="text-slate-400">
                  {d.contentLength} 字{d.hasAiFeedback ? ' · 已评估' : ''}
                  {d.selfAssessmentScore !== null ? ` · 自评 ${d.selfAssessmentScore} 分` : ''}
                </div>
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
            ref={diffDialogRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-label="版本对比"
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
            {diffView !== null && (
              <>
                <div className="mb-2 text-xs text-slate-400">
                  相对当前内容：新增 <span className="text-green-600">+{diffView.added}</span> 行 · 删除{' '}
                  <span className="text-red-600">-{diffView.removed}</span> 行（红=旧版内容，绿=当前内容）
                </div>
                <div className="min-h-0 flex-1 overflow-auto rounded border border-slate-200 font-mono text-xs dark:border-slate-600">
                  {diffView.lines.map((line, idx) => (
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
            )}
          </div>
        </div>
      )}
    </div>
  );
}
