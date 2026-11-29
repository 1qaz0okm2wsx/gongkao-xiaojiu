import { describe, expect, it } from 'vitest';
import { parseCsv, csvRowsToDtos, suggestMapping, recordToDto, jsonValueToDto } from '@main/services/csv';

describe('parseCsv', () => {
  it('基础解析', () => {
    const rows = parseCsv('a,b,c\n1,2,3');
    expect(rows).toEqual([
      ['a', 'b', 'c'],
      ['1', '2', '3']
    ]);
  });

  it('引号内逗号、转义引号、CRLF', () => {
    const rows = parseCsv('name,desc\r\n"张,三","他说""你好"""\r\n李四,普通');
    expect(rows[1]).toEqual(['张,三', '他说"你好"']);
    expect(rows[2]).toEqual(['李四', '普通']);
  });

  it('引号内换行保留', () => {
    const rows = parseCsv('a,b\n"多行\n文本",2');
    expect(rows[1]).toEqual(['多行\n文本', '2']);
  });

  it('跳过完全空行', () => {
    const rows = parseCsv('a,b\n\n1,2\n');
    expect(rows.length).toBe(2);
  });

  it('UTF-8 BOM 不污染首列', () => {
    const rows = parseCsv('\uFEFF题型,题干\n单选,测试');
    expect(rows[0]?.[0]).toBe('题型');
    expect(rows[1]?.[0]).toBe('单选');
  });
});

describe('suggestMapping', () => {
  it('识别常见别名', () => {
    const mapping = suggestMapping(['题型', '题干', '选项A', '选项B', '答案', '解析', '模块']);
    expect(mapping['题型']).toBe('type');
    expect(mapping['题干']).toBe('stem');
    expect(mapping['选项A']).toBe('option_a');
    expect(mapping['答案']).toBe('correct_answer');
    expect(mapping['模块']).toBe('module');
  });
});

describe('csvRowsToDtos', () => {
  it('完整转换单选题', () => {
    const rows = [
      ['题型', '题干', '选项A', '选项B', '选项C', '选项D', '答案', '解析', '模块', '难度'],
      ['单选', '下列正确的是', '甲', '乙', '丙', '丁', 'A', '因为甲', '言语理解', '3']
    ];
    const result = csvRowsToDtos(rows, suggestMapping(rows[0] as string[]));
    expect(result.errors.length).toBe(0);
    expect(result.rows.length).toBe(1);
    const dto = result.rows[0] as NonNullable<(typeof result.rows)[number]>;
    expect(dto.type).toBe('single_choice');
    expect(dto.module).toBe('verbal');
    expect(dto.options).toEqual({ A: '甲', B: '乙', C: '丙', D: '丁' });
    expect(dto.correctAnswer).toBe('A');
    expect(dto.difficulty).toBe(3);
  });

  it('多选答案按字母排序，非法行收集错误', () => {
    const rows = [
      ['题型', '题干', '选项A', '选项B', '选项C', '选项D', '答案', '模块'],
      ['多选', '多选题干', '甲', '乙', '丙', '丁', 'C、A、B', '数量关系'],
      ['单选', '', '甲', '乙', '丙', '丁', 'A', '言语理解']
    ];
    const result = csvRowsToDtos(rows, suggestMapping(rows[0] as string[]));
    expect(result.rows.length).toBe(1);
    expect(result.rows[0]?.correctAnswer).toEqual(['A', 'B', 'C']);
    expect(result.errors.length).toBe(1);
    expect(result.errors[0]?.index).toBe(1);
  });
});

describe('recordToDto 校验', () => {
  it('选择题少于 2 个选项抛错', () => {
    expect(() =>
      recordToDto({ stem: '题干', type: '单选', correct_answer: 'A', module: '言语理解' })
    ).toThrow(/至少/);
  });

  it('无法识别的题型抛错', () => {
    expect(() =>
      recordToDto({
        stem: '题干',
        type: '问答',
        correct_answer: 'A',
        module: '言语理解',
        option_a: 'x',
        option_b: 'y'
      })
    ).toThrow(/题型/);
  });

  it('答案字母不合法抛错', () => {
    expect(() =>
      recordToDto({
        stem: '题干',
        type: '单选',
        correct_answer: '甲',
        module: '言语理解',
        option_a: 'x',
        option_b: 'y'
      })
    ).toThrow(/选项字母/);
  });
});

describe('jsonValueToDto 校验（JSON 导入逐条边界）', () => {
  it('非对象条目抛错', () => {
    expect(() => jsonValueToDto(null, 0)).toThrow(/不是对象/);
    expect(() => jsonValueToDto([1, 2], 1)).toThrow(/不是对象/);
    expect(() => jsonValueToDto('文本', 2)).toThrow(/不是对象/);
  });

  it('题干为空/题型不合法/模块不合法抛错', () => {
    expect(() => jsonValueToDto({ stem: '  ', type: 'single_choice', module: 'verbal', correctAnswer: 'A' }, 3)).toThrow(/题干为空/);
    expect(() => jsonValueToDto({ stem: '题干', type: '判断题x', module: 'verbal', correctAnswer: 'A' }, 4)).toThrow(/题型不合法/);
    expect(() => jsonValueToDto({ stem: '题干', type: 'single_choice', module: '不存在', correctAnswer: 'A' }, 5)).toThrow(/模块不合法/);
  });

  it('合法条目通过且多选答案为数组', () => {
    const dto = jsonValueToDto(
      { stem: '题干', type: 'multiple_choice', module: 'verbal', correctAnswer: ['A', 'B'], options: { A: '甲', B: '乙' } },
      6
    );
    expect(dto.correctAnswer).toEqual(['A', 'B']);
  });

  it('多选题字符串答案 / 选择题无选项明确报错', () => {
    expect(() =>
      jsonValueToDto(
        { stem: '题干', type: 'multiple_choice', module: 'verbal', correctAnswer: 'AB', options: { A: '甲', B: '乙' } },
        7
      )
    ).toThrow(/答案 AB 不在选项范围/);
    expect(() =>
      jsonValueToDto({ stem: '题干', type: 'single_choice', module: 'verbal', correctAnswer: 'A' }, 8)
    ).toThrow(/至少需要 2 个选项/);
  });
});
