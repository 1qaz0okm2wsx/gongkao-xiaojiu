import { describe, expect, it } from 'vitest';
import { gradeAnswer, normalizeChoiceAnswer } from '@main/services/grade';
import { describeTrueFalseAnswer } from '@shared/text';

describe('gradeAnswer 判分', () => {
  it('单选题：字母相等即正确（忽略大小写与空白）', () => {
    expect(gradeAnswer('single_choice', 'A', 'A')).toBe(true);
    expect(gradeAnswer('single_choice', ' a ', 'A')).toBe(true);
    expect(gradeAnswer('single_choice', 'B', 'A')).toBe(false);
    expect(gradeAnswer('single_choice', null, 'A')).toBe(false);
    expect(gradeAnswer('single_choice', ['A'], 'A')).toBe(false); // 数组不合法
  });

  it('单选题：题库落库形态为归一化字母数组，同样可判分', () => {
    expect(gradeAnswer('single_choice', 'B', ['B'])).toBe(true);
    expect(gradeAnswer('single_choice', 'b', ['B'])).toBe(true);
    expect(gradeAnswer('single_choice', 'A', ['B'])).toBe(false);
    expect(gradeAnswer('single_choice', 'A', [])).toBe(false);
  });

  it('多选题历史字符串用户答案按字母集合判分', () => {
    expect(gradeAnswer('multiple_choice', 'AB', ['A', 'B'])).toBe(true);
    expect(gradeAnswer('multiple_choice', 'A,B', ['A', 'B'])).toBe(true);
    expect(gradeAnswer('multiple_choice', 'A、B', ['A', 'B'])).toBe(true);
    expect(gradeAnswer('multiple_choice', 'A', ['A', 'B'])).toBe(false);
  });

  it('多选题：集合相等判正确（顺序无关）', () => {
    expect(gradeAnswer('multiple_choice', ['A', 'C', 'B'], ['A', 'B', 'C'])).toBe(true);
    expect(gradeAnswer('multiple_choice', ['A'], ['A', 'B'])).toBe(false);
    expect(gradeAnswer('multiple_choice', ['A', 'A'], ['A', 'B'])).toBe(false);
  });

  it('多选题历史字符串答案（AB / A,B）按字母集合判分', () => {
    expect(gradeAnswer('multiple_choice', ['A', 'B'], 'AB')).toBe(true);
    expect(gradeAnswer('multiple_choice', ['B', 'A'], 'A,B')).toBe(true);
    expect(gradeAnswer('multiple_choice', ['A'], 'AB')).toBe(false);
  });

  it('判断题：对/错多形态归一化', () => {
    expect(gradeAnswer('true_false', '对', 'true')).toBe(true);
    expect(gradeAnswer('true_false', '正确', 'T')).toBe(true);
    expect(gradeAnswer('true_false', '错误', '错')).toBe(true);
    expect(gradeAnswer('true_false', '对', 'false')).toBe(false);
    // P2-6：无法归一化的作答视为未判分（null），不再误判为错
    expect(gradeAnswer('true_false', '不知道', 'true')).toBeNull();
  });

  it('填空题：trim 与空白归一化后比较', () => {
    expect(gradeAnswer('fill_blank', '鲁迅 ', '鲁迅')).toBe(true);
    expect(gradeAnswer('fill_blank', ['a', 'b'], ['a', 'b'])).toBe(true);
    expect(gradeAnswer('fill_blank', ['a'], ['a', 'b'])).toBe(false);
  });

  it('填空题：全半角标点归一化（防误判）', () => {
    expect(gradeAnswer('fill_blank', '北京,上海', '北京，上海')).toBe(true);
    expect(gradeAnswer('fill_blank', 'A；B：C', 'A;B:C')).toBe(true);
    expect(gradeAnswer('fill_blank', '（一）', '(一)')).toBe(true);
  });

  it('判断题：√/×/是/否/yes/no 广泛归一化', () => {
    expect(gradeAnswer('true_false', '√', '对')).toBe(true);
    expect(gradeAnswer('true_false', '×', 'false')).toBe(true);
    expect(gradeAnswer('true_false', '是', 'true')).toBe(true);
    expect(gradeAnswer('true_false', 'no', '错')).toBe(true);
  });

  it('判断题：题库答案为选项字母时经选项文本解析（否则永远判错）', () => {
    const options = { A: '正确', B: '错误' };
    expect(gradeAnswer('true_false', '错', 'B', options)).toBe(true);
    expect(gradeAnswer('true_false', '对', 'B', options)).toBe(false);
    expect(gradeAnswer('true_false', '对', 'A', options)).toBe(true);
    // 选项顺序不通用（A=是 B=否）时按选项文本而非字母位置
    expect(gradeAnswer('true_false', '否', 'B', { A: '是', B: '否' })).toBe(true);
    // 作答也用字母时同样解析
    expect(gradeAnswer('true_false', 'A', '正确', options)).toBe(true);
  });

  it('判断题：只有字母、无选项文本时按通行约定 A=对 B=错 兑底', () => {
    expect(gradeAnswer('true_false', '错', 'B')).toBe(true);
    expect(gradeAnswer('true_false', '对', 'A')).toBe(true);
    expect(gradeAnswer('true_false', '对', 'B')).toBe(false);
    expect(gradeAnswer('true_false', '错', ['B'])).toBe(true);
  });

  it('判断题答案展示：字母答案带选项文本显示为「B（错误）」', () => {
    expect(describeTrueFalseAnswer('B', { A: '正确', B: '错误' })).toBe('B（错误）');
    expect(describeTrueFalseAnswer('错', { A: '正确', B: '错误' })).toBe('错');
    expect(describeTrueFalseAnswer(null, null)).toBe('—');
  });

  it('填空题：按「|」拆分多空后逐空比较', () => {
    expect(gradeAnswer('fill_blank', '甲|乙', ['甲', '乙'])).toBe(true);
    expect(gradeAnswer('fill_blank', ' 甲 | 乙 ', ['甲', '乙'])).toBe(true);
    expect(gradeAnswer('fill_blank', '甲|丙', ['甲', '乙'])).toBe(false);
    expect(gradeAnswer('fill_blank', '甲|乙', '甲|乙')).toBe(true);
  });

  it('填空题：空答判错（null 归一为空串）', () => {
    expect(gradeAnswer('fill_blank', null, '答案')).toBe(false);
    expect(gradeAnswer('fill_blank', '', '答案')).toBe(false);
  });

  it('主观题返回 null（不自动判分）', () => {
    expect(gradeAnswer('subjective', '自由发挥', '参考答案')).toBeNull();
    expect(gradeAnswer('essay', '文章内容', '范文')).toBeNull();
  });
});

describe('normalizeChoiceAnswer', () => {
  it('大写化并排序', () => {
    expect(normalizeChoiceAnswer(['c', 'a'])).toEqual(['A', 'C']);
    expect(normalizeChoiceAnswer('b')).toEqual(['B']);
    // P2-7：重复字母去重
    expect(normalizeChoiceAnswer(['A', 'A', 'B'])).toEqual(['A', 'B']);
    expect(normalizeChoiceAnswer(['b', 'a', 'a'])).toEqual(['A', 'B']);
  });
});
