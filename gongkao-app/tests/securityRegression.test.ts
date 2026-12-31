/**
 * tests/securityRegression.test.ts — 2026-12-30 安全修复回归（S-1 / S-5）。
 *
 * S-1：明文 HTTP 只允许本机回环（localhost / 127.0.0.0/8 / ::1）；公网域名不能靠
 *      「前缀像私网 IP」绕过 `isLocalServiceHost`（否则 API Key 明文发往公网）。
 * S-5：CSV 导出中和 Excel 公式前缀（= + - @ / Tab / CR），且导出 → 导入可逆。
 */
import { describe, expect, it } from 'vitest';
import { isLocalServiceHost } from '@main/services/aiService';
import {
  csvRowsToDtos,
  neutralizeCsvFormula,
  parseCsv,
  stripCsvFormulaPrefix
} from '@main/services/csv';
import {
  buildExportCsv,
  suggestExportCsvMapping,
  type QuestionExportDto
} from '@main/services/questionExport';

describe('S-1 明文 HTTP 守卫只放行本机回环', () => {
  it('本机回环地址放行（127.0.0.1 / localhost / ::1）', () => {
    expect(isLocalServiceHost(new URL('http://127.0.0.1:11434').hostname)).toBe(true);
    expect(isLocalServiceHost(new URL('http://localhost:11434').hostname)).toBe(true);
    expect(isLocalServiceHost(new URL('http://[::1]:11434').hostname)).toBe(true);
    expect(isLocalServiceHost('127.0.0.5')).toBe(true);
  });

  it('公网域名不能靠前缀/后缀伪装绕过', () => {
    for (const url of [
      'http://10.evil.com/',
      'http://127.0.0.1.evil.com/',
      'http://192.168.evil.com/',
      'http://172.16.evil.com/',
      'http://169.254.evil.com/',
      'http://fc-evil.com/',
      'http://fd-evil.com/',
      'http://fe80-evil.com/',
      'http://foo.local/',
      'http://[::ffff:127.0.0.1]/',
      'http://[::ffff:10.0.0.1]/'
    ]) {
      expect(isLocalServiceHost(new URL(url).hostname), url).toBe(false);
    }
  });

  it('局域网 / 链路本地 / 未指定 IPv4 字面量不再允许明文 HTTP', () => {
    for (const host of ['10.0.0.1', '192.168.1.5', '172.16.0.1', '169.254.169.254', '0.0.0.0', '8.8.8.8']) {
      expect(isLocalServiceHost(host), host).toBe(false);
    }
  });
});

function exportDto(overrides: Partial<QuestionExportDto>): QuestionExportDto {
  return {
    type: 'single_choice',
    stem: '正常题干',
    options: { A: '甲', B: '乙' },
    correctAnswer: ['A'],
    explanation: '解析',
    module: 'verbal',
    subModule: '',
    difficulty: 3,
    source: '',
    year: null,
    cognitiveLevel: undefined,
    material: null,
    groupId: null,
    tags: [],
    ...overrides
  };
}

describe('S-5 CSV 公式注入中和（导出加前缀，导入可逆）', () => {
  it('= + - @ 开头的单元格导出时加单引号前缀', () => {
    const csv = buildExportCsv([
      exportDto({ stem: '=1+1' }),
      exportDto({ stem: '+cmd|calc' }),
      exportDto({ stem: '-2+3' }),
      exportDto({ stem: '@SUM(A1:A2)' })
    ]);
    const rows = parseCsv(csv);
    expect(rows[1]?.[1]).toBe("'=1+1");
    expect(rows[2]?.[1]).toBe("'+cmd|calc");
    expect(rows[3]?.[1]).toBe("'-2+3");
    expect(rows[4]?.[1]).toBe("'@SUM(A1:A2)");
  });

  it('Tab / 前导空格 + 公式也加前缀；普通文本不误伤', () => {
    expect(neutralizeCsvFormula('\t=1+1')).toBe("'\t=1+1");
    expect(neutralizeCsvFormula(' =1+1')).toBe("' =1+1");
    expect(neutralizeCsvFormula('填空：1+1=____')).toBe('填空：1+1=____');
    expect(neutralizeCsvFormula('普通文本')).toBe('普通文本');
    expect(neutralizeCsvFormula('')).toBe('');
  });

  it('导出 → 导入往返一致（stem / options / explanation 原样还原）', () => {
    const original = exportDto({
      stem: '=HYPERLINK("http://evil","点击")',
      options: { A: '=1+1', B: '=-2+3' },
      correctAnswer: ['A'],
      explanation: '@SUM(A1:A2) 解析'
    });
    const csv = buildExportCsv([original]);
    const rows = parseCsv(csv);
    expect(rows[1]?.[1] ?? '').toContain("'=HYPERLINK(");

    const mapping = suggestExportCsvMapping(rows[0] ?? []);
    const result = csvRowsToDtos(rows, mapping);
    expect(result.errors).toEqual([]);
    const back = result.rows[0];
    expect(back?.stem).toBe('=HYPERLINK("http://evil","点击")');
    expect(back?.options?.A).toBe('=1+1');
    expect(back?.options?.B).toBe('=-2+3');
    expect(back?.explanation).toBe('@SUM(A1:A2) 解析');
  });

  it('原有前导单引号 + 公式可逆（\'\'=x ↔ \'=x）；普通单引号文本不动', () => {
    expect(neutralizeCsvFormula("'=x")).toBe("''=x");
    expect(stripCsvFormulaPrefix("''=x")).toBe("'=x");
    expect(stripCsvFormulaPrefix("'=1+1")).toBe('=1+1');
    expect(stripCsvFormulaPrefix("'普通文本")).toBe("'普通文本");
    expect(stripCsvFormulaPrefix('普通文本')).toBe('普通文本');
  });
});
