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

/** 去掉 data URI 后仍残留的原始 <img>（历史手工数据）也计入图片。 */
const RAW_IMG_RE = /<img\b[^>]*>/gi;
const DATA_IMG_RE = /data:image\//g;
const DATA_IMG_TAG_RE = /<img\b[^>]*\bsrc\s*=\s*["']data:image\/[^"']*["'][^>]*>/gi;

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
    const dataCount = (part.match(DATA_IMG_RE) ?? []).length;
    // <img src="data:image/..."> 已由 data 计数覆盖；只补计没有 data URI 的历史原始 <img>。
    const rawCount = (part.replace(DATA_IMG_TAG_RE, '').match(RAW_IMG_RE) ?? []).length;
    count += dataCount + rawCount;
  }
  return count;
}

export function questionHasImages(fields: QuestionImageFields): boolean {
  return countQuestionImages(fields) > 0;
}