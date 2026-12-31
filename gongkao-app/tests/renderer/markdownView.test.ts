/**
 * tests/renderer/markdownView.test.ts — 笔记 [[question:id]] 链接的 URL 转换必须是纯函数可测的。
 *
 * react-markdown 默认 urlTransform 会清空自定义协议；此前该功能完全失效（href=""）。
 */
import { describe, expect, it } from 'vitest';
import {
  isSafeImageDataUrl,
  normalizeLegacyImageDataUrls,
  questionLinkUrlTransform
} from '@renderer/components/common/MarkdownView';

describe('MarkdownView 题目链接 URL 转换', () => {
  it('放行 gongkao-question://，拦截 javascript: 等危险协议', () => {
    expect(questionLinkUrlTransform('gongkao-question://abc-123')).toBe(
      'gongkao-question://abc-123'
    );
    expect(questionLinkUrlTransform('javascript:alert(1)')).toBe('');
    expect(questionLinkUrlTransform('https://example.com')).toBe('https://example.com');
  });
});

describe('MarkdownView 图片 data URI 安全过滤', () => {
  it('放行 png/jpeg/webp/gif/bmp base64 位图，拒绝 svg 与非图片 data URI', () => {
    for (const mime of ['png', 'jpeg', 'webp', 'gif', 'bmp']) {
      expect(isSafeImageDataUrl(`data:image/${mime};base64,AAAA`)).toBe(true);
    }
    expect(isSafeImageDataUrl('data:image/svg+xml;base64,PHN2Zz4=')).toBe(false);
    expect(isSafeImageDataUrl('data:text/html;base64,PHNjcmlwdD4=')).toBe(false);
    expect(isSafeImageDataUrl('javascript:alert(1)')).toBe(false);
  });

  it('旧版错标成 jpeg/png 的 BMP data URI 归一化为 image/bmp', () => {
    const legacy = '题干 ![图](data:image/jpeg;base64,Qk0oAAAAAAAAAAAAAAAA) 结束';
    expect(normalizeLegacyImageDataUrls(legacy)).toBe(
      '题干 ![图](data:image/bmp;base64,Qk0oAAAAAAAAAAAAAAAA) 结束'
    );
    const png = '![图](data:image/png;base64,iVBORw0KGgo=)';
    expect(normalizeLegacyImageDataUrls(png)).toBe(png);
    // 非 BM 魔数的普通 JPEG 不应被改写
    const jpeg = '![图](data:image/jpeg;base64,/9j/4AAQSkZJRg==)';
    expect(normalizeLegacyImageDataUrls(jpeg)).toBe(jpeg);
  });
});
