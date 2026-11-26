/**
 * common/MarkdownView.tsx — Markdown + KaTeX 数学公式渲染（提示词 3/8）。
 * 支持笔记内题目链接语法 [[question:id]]：渲染为可点击链接，点击回调 onQuestionLink。
 */
import { memo } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';

/** 笔记内题目链接协议：[[question:id]] → [查看题目](gongkao-question://id) */
const QUESTION_LINK_RE = /\[\[question:([a-zA-Z0-9-]+)\]\]/g;
const QUESTION_HREF_RE = /^gongkao-question:\/\/(.+)$/;

export const MarkdownView = memo(function MarkdownView({
  content,
  className,
  onQuestionLink
}: {
  content: string;
  className?: string;
  /** [[question:id]] 链接点击回调（传题目 id）；不传时链接渲染为不可点的标签 */
  onQuestionLink?: (questionId: string) => void;
}): JSX.Element {
  const prepared = content.replace(QUESTION_LINK_RE, '[查看题目](gongkao-question://$1)');
  return (
    <div className={`markdown-body ${className ?? ''}`}>
      <ReactMarkdown
        remarkPlugins={[remarkMath]}
        rehypePlugins={[rehypeKatex]}
        components={{
          a: ({ href, children }) => {
            const match = href !== undefined ? QUESTION_HREF_RE.exec(href) : null;
            const id = match?.[1];
            if (id !== undefined && id !== '') {
              if (onQuestionLink !== undefined) {
                return (
                  <button
                    type="button"
                    className="text-blue-600 underline hover:text-blue-500 dark:text-blue-400"
                    onClick={() => onQuestionLink(id)}
                  >
                    {children}
                  </button>
                );
              }
              return <span className="text-blue-600 dark:text-blue-400">{children}</span>;
            }
            return (
              <a href={href} target="_blank" rel="noreferrer">
                {children}
              </a>
            );
          }
        }}
      >
        {prepared}
      </ReactMarkdown>
    </div>
  );
});
