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
 * 这里仅对 <img src> 放行常见位图格式（含 BMP：部分源站 .bmp 以 image/jpeg 返回，
 * 导入端已按字节改标 image/bmp），不放行 SVG 或任意 data: 链接。
 */
export const SAFE_IMAGE_DATA_URL_RE = /^data:image\/(?:png|jpeg|webp|gif|bmp);base64,[a-z0-9+/]+=*$/i;

export function isSafeImageDataUrl(url: string): boolean {
  return SAFE_IMAGE_DATA_URL_RE.test(url);
}

/**
 * 兼容旧数据库里的错标 BMP：旧版导入把 BMP 字节写成了 image/jpeg 的 data URI
 * （base64 以 Qk 开头，即 'BM' 魔数），浏览器按 JPEG 解码会失败。
 * 渲染前把这类前缀改回 image/bmp，让历史数据无需重导也能显示。
 */
const MISLABELED_BMP_DATA_URL_RE = /data:image\/(?:jpeg|png|webp|gif);base64,(?=Qk[0-3])/gi;

export function normalizeLegacyImageDataUrls(content: string): string {
  return content.replace(MISLABELED_BMP_DATA_URL_RE, 'data:image/bmp;base64,');
}

/** 导出供单测：自定义题目协议必须原样保留，其它 URL 交给默认安全过滤。 */
export function questionLinkUrlTransform(url: string): string {
  if (QUESTION_HREF_RE.test(url)) return url;
  return defaultUrlTransform(url);
}

const urlTransform: UrlTransform = (url, key, node) => {
  if (key === 'src' && node.tagName === 'img' && isSafeImageDataUrl(url)) {
    return url;
  }
  // 笔记内题目链接是本地自定义协议；react-markdown 默认只放行 http/https/mailto 等，
  // 不放行会在渲染前被清成空字符串，导致 onQuestionLink 永远不触发。
  if (QUESTION_HREF_RE.test(url)) {
    return url;
  }
  return defaultUrlTransform(url);
};

/**
 * 历史题库里可能有原始 HTML `<img src="...">`（旧导入器/手工编辑）。
 * react-markdown 默认不解析原始 HTML，会把它当普通文字显示；而图片统计
 * （has_images / image_count）把这些标签计为图片——造成「有图」筛选出的题看不到图。
 * 这里把可安全加载的 <img>（data 位图 / http(s)）转换为 Markdown 图片语法。
 */
const RAW_IMG_TAG_RE = /<img\b[^>]*>/gi;
const IMG_SRC_RE = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const IMG_ALT_RE = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i;

function rawImgTagsToMarkdown(content: string): string {
  return content.replace(RAW_IMG_TAG_RE, (tag) => {
    const srcMatch = IMG_SRC_RE.exec(tag);
    const src = (srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3] ?? '').trim();
    if (src === '') return '';
    const isSafeData = isSafeImageDataUrl(src);
    const isRemote = /^https?:\/\//i.test(src);
    if (!isSafeData && !isRemote) return '';
    const altMatch = IMG_ALT_RE.exec(tag);
    const alt = (altMatch?.[1] ?? altMatch?.[2] ?? '图片').replace(/[()[\]]/g, '');
    return `![${alt}](${src})`;
  });
}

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
  const prepared = normalizeLegacyImageDataUrls(rawImgTagsToMarkdown(content)).replace(
    QUESTION_LINK_RE,
    '[查看题目](gongkao-question://$1)'
  );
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
