/**
 * components/practice/NoteEditorPopover.tsx — 解析面板内的题目笔记入口（提示词 8）。
 * 笔记与 question_id 关联；支持 Markdown 源码编辑与实时预览；自动加载已有笔记。
 * F-3：新增 TipTap 富文本模式（内容存 contentJson，同时同步导出 contentMarkdown）。
 */
import { useEffect, useRef, useState } from 'react';
import { invoke } from '@renderer/lib/ipc';
import { MarkdownView } from '@renderer/components/common/MarkdownView';
import { QuestionPreviewDialog } from '@renderer/components/common/QuestionPreviewDialog';
import { RichTextNoteEditor } from '@renderer/components/common/RichTextNoteEditor';
import { confirmDialog } from '@renderer/components/common/confirm';
import { useFocusTrap } from '@renderer/lib/focusTrap';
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
  /** F-3：TipTap 文档 JSON（富文本模式写入；Markdown 模式保存时清空） */
  const [contentJson, setContentJson] = useState<string | null>(null);
  const [richMode, setRichMode] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  /** F19-23：保存进行中点击关闭不能再静默 return —— 给出明确提示 */
  const [closeNotice, setCloseNotice] = useState<string | null>(null);
  /** [[question:id]] 链接点击后的题目预览；不设置时链接只能渲染成不可点的 span */
  const [previewQuestionId, setPreviewQuestionId] = useState<string | null>(null);
  // 同步保存锁：setSaving 是异步的，双击「保存」会发出两个 id: undefined 请求并插入两条笔记。
  const savingRef = useRef(false);
  const questionIdRef = useRef(questionId);
  questionIdRef.current = questionId;
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(true, dialogRef);

  useEffect(() => {
    let cancelled = false;
    // 切题后必须先清空上一题的笔记状态：否则 Q2 没有笔记时会保留 Q1 的 id/标题/内容，
    // 保存时会把 Q1 笔记改挂到 Q2 并覆盖内容。
    setNote(null);
    setTitle('');
    setContent('');
    setContentJson(null);
    setRichMode(false);
    setSaved(false);
    setError(null);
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
          if (cancelled) return;
          setNote(full.note);
          setTitle(full.note.title);
          setContent(full.note.contentMarkdown);
          setContentJson(full.note.contentJson);
          // 已有富文本结构（contentJson 是合法文档）时默认进入富文本模式
          setRichMode(full.note.contentJson !== null && full.note.contentJson.trim() !== '');
        }
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [questionId]);

  const save = async (): Promise<void> => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setCloseNotice(null);
    const targetQuestionId = questionId;
    try {
      const res = await invoke('notes:save', {
        id: note?.id,
        targetType: 'question',
        targetId: targetQuestionId,
        title: title === '' ? `笔记：${questionStem}` : title,
        contentMarkdown: content,
        // F-3：富文本模式保存 TipTap JSON；Markdown 模式传空串让服务端清空 contentJson
        contentJson: richMode ? (contentJson ?? '') : ''
      });
      const full = await invoke('notes:get', { id: res.id });
      // 保存期间切题：旧题响应不能把笔记挂到新题上
      if (questionIdRef.current !== targetQuestionId) return;
      setNote(full.note);
      setContentJson(full.note.contentJson);
      setSaved(true);
      setTimeout(() => setSaved(false), 1500);
    } catch (e) {
      if (questionIdRef.current === targetQuestionId) {
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const isDirty =
    note === null
      ? title.trim() !== '' || content.trim() !== ''
      : title !== note.title ||
        content !== note.contentMarkdown ||
        (contentJson ?? null) !== (note.contentJson ?? null);

  /** 关闭前检查未保存内容：X / 遮罩 / 关闭按钮都不能静默丢弃用户输入。 */
  const requestClose = async (): Promise<void> => {
    if (savingRef.current) {
      setCloseNotice('笔记正在保存，请稍候再关闭…');
      return;
    }
    if (isDirty) {
      const discard = await confirmDialog({
        title: '放弃未保存的笔记？',
        message: '当前笔记有未保存的修改，关闭后将丢失。',
        confirmText: '放弃并关闭',
        cancelText: '继续编辑',
        danger: true
      });
      if (!discard) return;
    }
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => void requestClose()}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="题目笔记编辑"
        className="card flex max-h-[88vh] w-[680px] max-w-full flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3 dark:border-slate-700">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold">题目笔记</h3>
            <p className="truncate text-xs text-slate-400">{questionStem}…</p>
          </div>
          <button type="button" className="btn-ghost" onClick={() => void requestClose()}>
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
            <button
              type="button"
              className={`chip ${richMode ? 'border-blue-500 text-blue-600' : 'border-slate-300'}`}
              aria-pressed={richMode}
              onClick={() => {
                setShowPreview(false);
                setRichMode((prev) => !prev);
              }}
            >
              {richMode ? '富文本 ✓' : '富文本'}
            </button>
            <span className="ml-auto text-slate-400">
              {richMode ? 'TipTap 富文本（保存为 contentJson）' : 'Markdown 源码 · 支持 [[question:id]] 引用'}
            </span>
          </div>
          {showPreview ? (
            <div className="min-h-[220px] rounded border border-slate-200 p-3 dark:border-slate-600">
              <MarkdownView content={content} onQuestionLink={setPreviewQuestionId} />
            </div>
          ) : richMode ? (
            <RichTextNoteEditor
              key={`${questionId}:${note?.id ?? 'new'}:rich`}
              initialMarkdown={content}
              initialJson={contentJson}
              ariaLabel="题目笔记富文本"
              onChange={(markdown, json) => {
                setContent(markdown);
                setContentJson(json);
              }}
            />
          ) : (
            <textarea
              className="input min-h-[220px] w-full font-mono"
              placeholder="写下这道题的心得、错因、相关考点…"
              value={content}
              onChange={(e) => {
                setContent(e.target.value);
                // 手改 Markdown 后旧的富文本结构已过期：清空，下次切富文本按当前 Markdown 重建
                setContentJson(null);
              }}
            />
          )}
          {error !== null && <p className="text-xs text-red-600">{error}</p>}
        </div>
        <div className="flex items-center justify-between border-t border-slate-200 px-4 py-3 dark:border-slate-700">
          <span className="text-xs text-green-600">
            {saved ? '已保存 ✓' : ''}
            {closeNotice !== null && (
              <span role="status" className="ml-2 text-amber-600">
                {closeNotice}
              </span>
            )}
          </span>
          <div className="flex gap-2">
            <button
              type="button"
              className="btn-ghost"
              aria-disabled={saving}
              title={saving ? '笔记正在保存，请稍候' : undefined}
              onClick={() => void requestClose()}
            >
              关闭
            </button>
            <button
              type="button"
              className="btn-primary"
              disabled={saving}
              onClick={() => void save()}
            >
              {saving ? '保存中…' : '保存笔记'}
            </button>
          </div>
        </div>
      </div>
      {previewQuestionId !== null && (
        <QuestionPreviewDialog
          questionId={previewQuestionId}
          onClose={() => setPreviewQuestionId(null)}
        />
      )}
    </div>
  );
}
