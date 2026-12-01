import { describe, expect, it } from 'vitest';
import { countQuestionImages, questionHasImages } from '@main/services/imageStats';

const DATA = '![图片](data:image/png;base64,iVBORw0KGgo=)';
const JPEG = '![图片](data:image/jpeg;base64,/9j/4AAQSkZJRg==)';

describe('题目图片属性（与题型正交）', () => {
  it('题干/选项/材料/解析任一含图都计数', () => {
    expect(
      countQuestionImages({
        stem: `看图 ${DATA}`,
        options: { A: JPEG, B: '文字' },
        material: `材料 ${DATA}`,
        explanation: '解析无图'
      })
    ).toBe(3);
    expect(questionHasImages({ stem: '纯文字' })).toBe(false);
    expect(questionHasImages({ options: { A: DATA } })).toBe(true);
  });

  it('历史 raw <img> 也计入，但不会与 data URI 重复计数', () => {
    expect(countQuestionImages({ stem: '<img src="https://example.com/a.png">' })).toBe(1);
    expect(countQuestionImages({ stem: '<img src="data:image/png;base64,abc">' })).toBe(1);
    // 无引号写法也是 1 次，不能 data + raw 双计
    expect(countQuestionImages({ stem: '<img src=data:image/png;base64,abc>' })).toBe(1);
    expect(countQuestionImages({ stem: '<img src="data:image/png;base64,abc">\n![x](data:image/png;base64,abc)' })).toBe(2);
  });
});