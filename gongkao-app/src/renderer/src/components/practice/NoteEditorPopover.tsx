/**
 * components/practice/NoteEditorPopover.tsx — 解析面板内的题目笔记入口（提示词 8）。
 * 笔记与 question_id 关联；支持 Markdown 源码编辑与实时预览；自动加载已有笔记。
 */
import { useEffect, useState } from 'react';
import { invoke } from '@renderer/lib/ipc';
import { MarkdownView } from '@renderer/components/common/MarkdownView';
import { X } from 'lucide-react';
import type { Note } from '@shared/types';

export function NoteEditorPopover({
  questionId,
  questionStem,
  onClose
}: {
  questionId: string;
  questionStem: string;
  onClose: () => void;
}): JSX.Element {
  const [note, setNote] = useState<Note | null>(null);
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [showPreview, setShowPreview] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const load = async (): Promise<void> => {
      try {
        const res = await invoke('notes:list', {
          page: 1,
          pageSize: 5,
          filters: { targetType: 'question', questionId }
        });
        const first = res.items[0];
        if (first !== undefined) {
          const full = await invoke('notes:get', { id: first.id });
          setNote(full.note);
          setTitle(full.note.title);
          setContent(full.note.contentMarkdown);
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    };
    void load();
  }, [questionId]);

  const save = async (): Promise<void> => {
    try {
      const res = await invoke('notes:save', {
        id: note?.id,
        targetType: 'question',
        targetId: questionId,
        title: title === '' ? `笔记：${questionStem}` : title,
        contentMarkdown: content
      });
      const full = await invoke('notes:get', { id: res.id });
      setNote(full.note);
      setSaved(true);
      setTimeout(() => setSaved(false), 1500);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div
        className="card flex max-h-[88vh] w-[680px] max-w-full flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3 dark:border-slate-700">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold">题目笔记</h3>
            <p className="truncate text-xs text-slate-400">{questionStem}…</p>
          </div>
          <button type="button" className="btn-ghost" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <div className="flex-1 space-y-3 overflow-auto p-4">
          <input
            className="input w-full"
            placeholder="笔记标题"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
          <div className="flex gap-2 text-xs">
            <button
              type="button"
              className={`chip ${!showPreview ? 'border-blue-500 text-blue-600' : 'border-slate-300'}`}
              onClick={() => setShowPreview(false)}
            >
              编辑
            </button>
            <button
              type="button"
              className={`chip ${showPreview ? 'border-blue-500 text-blue-600' : 'border-slate-300'}`}
              onClick={() => setShowPreview(true)}
            >
              预览
            </button>
            <span className="ml-auto text-slate-400">支持 Markdown 与 [[question:id]] 引用</span>
          </div>
          {showPreview ? (
            <div className="min-h-[220px] rounded border border-slate-200 p-3 dark:border-slate-600">
              <MarkdownView content={content} />
            </div>
          ) : (
            <textarea
              className="input min-h-[220px] w-full font-mono"
              placeholder="写下这道题的心得、错因、相关考点…"
              value={content}
              onChange={(e) => setContent(e.target.value)}
            />
          )}
          {error !== null && <p className="text-xs text-red-600">{error}</p>}
        </div>
        <div className="flex items-center justify-between border-t border-slate-200 px-4 py-3 dark:border-slate-700">
          <span className="text-xs text-green-600">{saved ? '已保存 ✓' : ''}</span>
          <div className="flex gap-2">
            <button type="button" className="btn-ghost" onClick={onClose}>
              关闭
            </button>
            <button type="button" className="btn-primary" onClick={() => void save()}>
              保存笔记
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
