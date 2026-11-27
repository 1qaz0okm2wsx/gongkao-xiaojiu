import { describe, expect, it } from 'vitest';
import { summarizeStem } from '@main/services/questionService';

describe('题库列表题干预览（图片题）', () => {
  it('把 Markdown data URI 图片替换成 [图片]，不把 base64 当文字显示', () => {
    const image = '![图片](data:image/png;base64,iVBORw0KGgo=)';
    expect(summarizeStem(`图表题\n\n${image}\n\n请选择`)).toBe('图表题 [图片] 请选择');
  });

  it('纯图片题显示占位符而不是空字符串', () => {
    expect(summarizeStem('![图片](data:image/png;base64,iVBORw0KGgo=)')).toBe('[图片题]');
  });

  it('兼容 raw img 标签并压缩空白', () => {
    expect(summarizeStem('请看 <img src="data:image/png;base64,abc" /> 作答')).toBe('请看 [图片] 作答');
  });
});
