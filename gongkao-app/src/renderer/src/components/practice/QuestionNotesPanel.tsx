/**
 * components/practice/QuestionNotesPanel.tsx — 题目下方的「做题思路 / 笔记」折叠面板。
 *
 * 与做题页原有笔记入口共用 notes 表（targetType=question）；这里只负责内联展示与展开/收起。
 * 设置 ui.showQuestionNotes=0 时整个面板由 PracticePage 隐藏。
 */
import { useEffect, useState } from 'react';
import { ChevronDown, ChevronUp, NotebookPen } from 'lucide-react';
import { invoke } from '@renderer/lib/ipc';
import { MarkdownView } from '@renderer/components/common/MarkdownView';
import type { Note, QuestionHistory } from '@shared/types';

export function QuestionNotesPanel({
  questionId,
  onOpenNote
}: {
  questionId: string;
  onOpenNote: () => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState<Note | null>(null);
  const [history, setHistory] = useState<QuestionHistory | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setOpen(false);
    setNote(null);
    setHistory(null);
    setError(null);
  }, [questionId]);

  // 题目做过的次数：直接读作答记录（个人数据 JSON 里也会同步一份）。
  useEffect(() => {
    let cancelled = false;
    void invoke('question:history', { id: questionId })
      .then((res) => {
        if (!cancelled) setHistory(res);
      })
      .catch(() => {
        /* 统计失败不影响笔记面板 */
      });
    return () => {
      cancelled = true;
    };
  }, [questionId]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const res = await invoke('notes:list', {
          page: 1,
          pageSize: 5,
          filters: { targetType: 'question', questionId }
        });
        const first = res.items[0];
        if (first === undefined) {
          if (!cancelled) setNote(null);
          return;
        }
        const full = await invoke('notes:get', { id: first.id });
        if (!cancelled) setNote(full.note);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, questionId]);

  return (
    <div className="border-t border-slate-100 dark:border-slate-700/60">
      <button
        type="button"
        className="flex w-full items-center justify-between gap-2 px-4 py-2 text-left text-xs text-slate-500 transition-colors hover:bg-slate-50 dark:text-slate-400 dark:hover:bg-slate-700/40"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="flex items-center gap-1.5">
          <NotebookPen size={13} />
          做题思路 / 笔记
          {history !== null && (
            <span className="text-[11px] text-slate-400">
              本题已做 {history.attempts} 次{history.attempts > 0 ? ` · 对 ${history.correct} 次` : ''}
            </span>
          )}
          {note !== null && <span className="text-[11px] text-slate-400">（已有记录）</span>}
        </span>
        {open ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
      </button>
      {open && (
        <div className="space-y-2 px-4 pb-3 text-sm">
          {loading && <p className="text-xs text-slate-400">正在读取笔记…</p>}
          {error !== null && <p className="text-xs text-red-500">{error}</p>}
          {!loading && error === null && note === null && (
            <p className="text-xs text-slate-400">还没有记录，点击「添加笔记」写下这道题的思路。</p>
          )}
          {note !== null && (
            <div className="rounded-md border border-slate-100 bg-slate-50 px-3 py-2 dark:border-slate-700 dark:bg-slate-700/30">
              {note.title.trim() !== '' && (
                <p className="mb-1 text-xs font-medium text-slate-600 dark:text-slate-300">{note.title}</p>
              )}
              <MarkdownView content={note.contentMarkdown} className="text-sm" />
            </div>
          )}
          <button type="button" className="btn-outline py-1 text-xs" onClick={onOpenNote}>
            <NotebookPen size={13} /> {note === null ? '添加笔记' : '编辑笔记'}
          </button>
        </div>
      )}
    </div>
  );
}