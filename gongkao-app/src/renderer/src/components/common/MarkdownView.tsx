/**
 * common/MarkdownView.tsx — Markdown + KaTeX 数学公式渲染（提示词 3/8）。
 * 支持笔记内题目链接语法 [[question:id]]：渲染为可点击链接，点击回调 onQuestionLink。
 */
import { memo } from 'react';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import type { UrlTransform } from 'react-markdown';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';

/** 笔记内题目链接协议：[[question:id]] → [查看题目](gongkao-question://id) */
const QUESTION_LINK_RE = /\[\[question:([a-zA-Z0-9-]+)\]\]/g;
const QUESTION_HREF_RE = /^gongkao-question:\/\/(.+)$/;

/**
 * 本地离线题库的图片以 base64 data URI 内嵌。默认 urlTransform 会丢弃 data:，
 * 这里仅对 <img src> 放行常见位图格式，不放行 SVG 或任意 data: 链接。
 */
const SAFE_IMAGE_DATA_URL_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,[a-z0-9+/]+=*$/i;

const urlTransform: UrlTransform = (url, key, node) => {
  if (key === 'src' && node.tagName === 'img' && SAFE_IMAGE_DATA_URL_RE.test(url)) {
    return url;
  }
  return defaultUrlTransform(url);
};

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
        urlTransform={urlTransform}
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
