/**
 * tests/renderer/markdownView.test.ts — 笔记 [[question:id]] 链接的 URL 转换必须是纯函数可测的。
 *
 * react-markdown 默认 urlTransform 会清空自定义协议；此前该功能完全失效（href=""）。
 */
import { describe, expect, it } from 'vitest';
import { questionLinkUrlTransform } from '@renderer/components/common/MarkdownView';

describe('MarkdownView 题目链接 URL 转换', () => {
  it('放行 gongkao-question://，拦截 javascript: 等危险协议', () => {
    expect(questionLinkUrlTransform('gongkao-question://abc-123')).toBe(
      'gongkao-question://abc-123'
    );
    expect(questionLinkUrlTransform('javascript:alert(1)')).toBe('');
    expect(questionLinkUrlTransform('https://example.com')).toBe('https://example.com');
  });
});
