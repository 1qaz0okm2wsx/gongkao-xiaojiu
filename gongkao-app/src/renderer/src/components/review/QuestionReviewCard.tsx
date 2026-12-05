/**
 * components/review/QuestionReviewCard.tsx — 我的错题 / 收藏 / 笔记里的单题卡片。
 *
 * 按题目划分，不带「笔记标题」这种层级：题干 → 选项 → 正确答案 → 解析 → 笔记输入。
 * 与粉笔解析页一致，但去掉了会员广告/解析视频等推广位。
 */
import { MarkdownView } from '@renderer/components/common/MarkdownView';
import { SourceMissingNotice } from '@renderer/components/common/SourceMissingNotice';
import { isMissingSourceAnswer, isMissingSourceExplanation } from '@renderer/lib/sourceContent';
import { QuestionNoteInline } from '@renderer/components/practice/QuestionNoteInline';
import {
  DIFFICULTY_LABELS,
  EXAM_MODULE_LABELS,
  QUESTION_TYPE_LABELS
} from '@shared/constants';
import { describeTrueFalseAnswer } from '@shared/text';
import type { AnswerRecordView, Question } from '@shared/types';

function answerText(answer: unknown, question: Question): string {
  if (answer === null || answer === undefined || answer === '') return '—';
  if (question.type === 'true_false') {
    return describeTrueFalseAnswer(answer as string | string[], question.options);
  }
  return Array.isArray(answer) ? answer.join('、') : String(answer);
}

export function QuestionReviewCard({
  question,
  records,
  noteId,
  noteCount = 1
}: {
  question: Question;
  records: AnswerRecordView[];
  noteId?: string | null;
  noteCount?: number;
}): JSX.Element {
  // 只从真实作答记录中取最近一次；收藏/存疑等浏览记录 userAnswer=null，
  // 不能让它们把真正的答案顶掉。若从未作答则退回全部记录展示空白。
  const attemptedRecords = records.filter((record) => record.userAnswer !== null);
  const latestPool = attemptedRecords.length > 0 ? attemptedRecords : records;
  const latest = latestPool.reduce<AnswerRecordView | undefined>(
    (best, record) => (best === undefined || record.answeredAt > best.answeredAt ? record : best),
    undefined
  );
  const attempts = records.filter((record) => record.userAnswer !== null).length;
  const correct = records.filter((record) => record.isCorrect === true).length;
  const options = question.options;

  return (
    <article className="card space-y-3 p-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
        <span className="rounded bg-blue-50 px-1.5 py-0.5 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300">
          {EXAM_MODULE_LABELS[question.module] ?? question.module}
        </span>
        <span>{QUESTION_TYPE_LABELS[question.type]}</span>
        <span>{DIFFICULTY_LABELS[question.difficulty]}</span>
        {question.subModule !== '' && <span>{question.subModule}</span>}
        {question.year !== null && <span>{question.year}</span>}
        {question.source !== '' && <span className="min-w-0 truncate">{question.source}</span>}
        {attempts > 0 && (
          <span className="text-slate-400">
            做过 {attempts} 次 · 对 {correct} 次
          </span>
        )}
        {question.hasImages && <span className="text-slate-400">含图</span>}
      </div>

      {question.material !== null && question.material.trim() !== '' && (
        <div className="rounded-md bg-slate-50 p-3 text-sm dark:bg-slate-700/40">
          <div className="mb-1 text-xs font-semibold text-slate-400">材料</div>
          <MarkdownView content={question.material} />
        </div>
      )}

      <MarkdownView content={question.stem} className="text-[15px]" />

      {options !== null && Object.keys(options).length > 0 && (
        <ul className="space-y-1.5 text-sm">
          {Object.entries(options)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([label, text]) => {
              const correctAnswer = question.correctAnswer;
              const isCorrectOption = Array.isArray(correctAnswer)
                ? correctAnswer.includes(label)
                : correctAnswer === label;
              return (
                <li
                  key={label}
                  className={`flex gap-2 rounded-md px-2 py-1 ${
                    isCorrectOption ? 'bg-green-50 dark:bg-green-900/20' : ''
                  }`}
                >
                  <span className={`font-semibold ${isCorrectOption ? 'text-green-700 dark:text-green-400' : ''}`}>
                    {label}.
                  </span>
                  <MarkdownView content={text} className="option-text min-w-0 flex-1" />
                </li>
              );
            })}
        </ul>
      )}

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-md border border-green-200 bg-green-50 px-3 py-2 text-sm dark:border-green-800 dark:bg-green-900/30">
        <span>
          正确答案：
          <span className="font-bold text-green-700 dark:text-green-300">
            {isMissingSourceAnswer(question.correctAnswer)
              ? '源数据缺失'
              : answerText(question.correctAnswer, question)}
          </span>
        </span>
        {latest !== undefined && latest.userAnswer !== null && (
          <span className={latest.isCorrect === false ? 'text-red-600 dark:text-red-400' : 'text-slate-600 dark:text-slate-300'}>
            你的答案：<b>{answerText(latest.userAnswer, question)}</b>
          </span>
        )}
      </div>

      {isMissingSourceAnswer(question.correctAnswer) && <SourceMissingNotice kind="answer" />}

      {isMissingSourceExplanation(question.explanation) ? (
        <SourceMissingNotice kind="explanation" />
      ) : (
        question.explanation !== '' && (
          <div>
            <div className="mb-1 text-xs font-semibold text-slate-500 dark:text-slate-400">解析</div>
            <MarkdownView content={question.explanation} className="text-sm" />
          </div>
        )
      )}

      <QuestionNoteInline
        questionId={question.id}
        initialNoteId={noteId ?? null}
        className="border-t border-slate-100 pt-3 dark:border-slate-700"
      />
      {noteCount > 1 && (
        <p className="text-[11px] text-slate-400">该题有 {noteCount} 条笔记，上面显示最新一条。</p>
      )}
    </article>
  );
}
