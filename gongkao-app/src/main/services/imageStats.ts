/**
 * services/imageStats.ts — 题目图片属性计算（纯函数，主进程 / 测试共用）。
 *
 * 图片不是题型：任何模块、任何题型都可能有图。这里只根据题目实际字段统计，
 * 不按 module / type 推断。导入、手工保存、内容包校验都走同一口径。
 */

export interface QuestionImageFields {
  stem?: string | null | undefined;
  options?: Readonly<Record<string, string>> | null | undefined;
  material?: string | null | undefined;
  explanation?: string | null | undefined;
}

/**
 * 只统计「渲染器实际会显示」的图片：
 * - Markdown 图片：`![alt](data:image/... 或 http(s)://...)`；
 * - 历史 raw `<img>` 标签（MarkdownView 会转换为 Markdown 图片）。
 * 纯文本里出现的 base64 字符串不会被渲染，因此不再计入（否则「有图」筛选会出空题）。
 */
const RAW_IMG_RE = /<img\b[^>]*>/gi;
const MARKDOWN_IMAGE_RE = /!\[[^\]]*\]\((?:data:image\/[^)]*|https?:\/\/[^)]*)\)/gi;

export function countQuestionImages(fields: QuestionImageFields): number {
  const parts: string[] = [];
  if (typeof fields.stem === 'string') parts.push(fields.stem);
  if (fields.options !== null && fields.options !== undefined) {
    for (const value of Object.values(fields.options)) {
      if (typeof value === 'string') parts.push(value);
    }
  }
  if (typeof fields.material === 'string') parts.push(fields.material);
  if (typeof fields.explanation === 'string') parts.push(fields.explanation);

  let count = 0;
  for (const part of parts) {
    count += (part.match(RAW_IMG_RE) ?? []).length;
    count += (part.match(MARKDOWN_IMAGE_RE) ?? []).length;
  }
  return count;
}

export function questionHasImages(fields: QuestionImageFields): boolean {
  return countQuestionImages(fields) > 0;
}