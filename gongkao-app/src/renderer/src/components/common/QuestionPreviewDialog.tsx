/**
 * common/QuestionPreviewDialog.tsx — 笔记 [[question:id]] 链接点击后的题目预览弹窗：
 * 题干（Markdown+KaTeX）、选项、正确答案、解析与元信息，不打断当前笔记浏览。
 */
import { useEffect, useRef, useState } from 'react';
import { invoke } from '@renderer/lib/ipc';
import { MarkdownView } from '@renderer/components/common/MarkdownView';
import { useFocusTrap } from '@renderer/lib/focusTrap';
import { EXAM_MODULE_LABELS } from '@shared/constants';
import { describeTrueFalseAnswer } from '@shared/text';
import type { Question } from '@shared/types';
import { X } from 'lucide-react';

export function QuestionPreviewDialog({
  questionId,
  onClose
}: {
  questionId: string;
  onClose: () => void;
}): JSX.Element {
  const [question, setQuestion] = useState<Question | null>(null);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(true, dialogRef);

  useEffect(() => {
    let cancelled = false;
    setQuestion(null);
    setError(null);
    invoke('question:detail', { id: questionId })
      .then((res) => {
        if (!cancelled) setQuestion(res.question);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [questionId]);

  const options = question !== null ? question.options : null;
  const correctText = (() => {
    if (question === null) return '';
    const ans = question.correctAnswer;
    if (question.type === 'true_false') return describeTrueFalseAnswer(ans, options);
    return Array.isArray(ans) ? ans.join('、') : ans;
  })();

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={(e) => {
        // 预览弹窗可能嵌在笔记编辑器遮罩内：关闭预览时不能把外层也一起关掉。
        e.stopPropagation();
        onClose();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="题目预览"
        className="max-h-[85vh] w-full max-w-2xl overflow-auto rounded-lg bg-white p-5 shadow-xl dark:bg-slate-800"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-3 flex items-start justify-between gap-3">
          <div className="text-xs text-slate-400">
            {question !== null && (
              <>
                {EXAM_MODULE_LABELS[question.module] ?? question.module} · {question.subModule} ·
                难度 {question.difficulty}
                {question.source !== '' && ` · ${question.source}`}
              </>
            )}
          </div>
          <button type="button" onClick={onClose} aria-label="关闭">
            <X size={16} />
          </button>
        </div>

        {error !== null ? (
          <p className="py-8 text-center text-sm text-red-600">题目加载失败：{error}</p>
        ) : question === null ? (
          <p className="py-8 text-center text-sm text-slate-400">加载中…</p>
        ) : (
          <div className="space-y-4 text-sm">
            {question.material !== null && question.material !== '' && (
              <div className="rounded-md bg-slate-50 p-3 dark:bg-slate-700">
                <div className="mb-1 text-xs font-semibold text-slate-400">材料</div>
                <MarkdownView content={question.material} />
              </div>
            )}
            <MarkdownView content={question.stem} />
            {options !== null && (
              <ul className="space-y-1.5">
                {Object.entries(options)
                  .sort(([a], [b]) => a.localeCompare(b))
                  .map(([label, text]) => (
                    <li key={label} className="flex gap-2">
                      <span className="font-semibold">{label}.</span>
                      <MarkdownView content={text} className="option-text min-w-0 flex-1" />
                    </li>
                  ))}
              </ul>
            )}
            <div className="rounded-md border border-green-200 bg-green-50 p-2 text-xs dark:border-green-800 dark:bg-green-900/30">
              正确答案：<span className="font-bold">{correctText}</span>
            </div>
            {question.explanation !== '' && (
              <div>
                <div className="mb-1 text-xs font-semibold text-slate-400">解析</div>
                <MarkdownView content={question.explanation} />
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
