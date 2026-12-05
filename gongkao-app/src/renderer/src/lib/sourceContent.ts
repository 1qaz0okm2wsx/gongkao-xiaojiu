/**
 * 源数据缺失占位识别。
 *
 * 粉笔源 JSON 本身缺少参考答案 / 解析时，导入器会写入显式占位文本（绝不编造内容）。
 * 界面必须把它当成「源数据缺失」提示，而不是当普通答案/解析渲染，否则用户会误以为
 * 应用把解析写坏了。
 */
export const MISSING_SOURCE_ANSWER_MARKER = '粉笔源数据未提供参考答案';
export const MISSING_SOURCE_EXPLANATION_MARKER = '粉笔源数据未提供解析';

export function isMissingSourceAnswer(value: unknown): boolean {
  return typeof value === 'string' && value.includes(MISSING_SOURCE_ANSWER_MARKER);
}

export function isMissingSourceExplanation(value: unknown): boolean {
  return typeof value === 'string' && value.includes(MISSING_SOURCE_EXPLANATION_MARKER);
}
