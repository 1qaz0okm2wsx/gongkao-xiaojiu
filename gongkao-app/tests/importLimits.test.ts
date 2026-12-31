/**
 * tests/importLimits.test.ts — S-10 手动导入资源上限（真实临时文件，不分配大内存）。
 *
 * 覆盖：
 * - assertImportFileSize 纯函数边界（等于上限通过 / 超 1 字节拒绝）；
 * - 默认上限 64MB：用 truncateSync 造逻辑大小 64MB+1 的文件，在 readFileSync 前被拒（瞬间完成）；
 * - countJsonTopLevelItems：空数组 / 字符串内括号逗号 / 嵌套 / BOM / 单对象 / stopAfter 提前返回；
 * - JSON 行数在 JSON.parse 之前预检（小上限注入），恰好等于上限通过；
 * - CSV 解析过程中超限立即抛 CsvRowLimitError，parseImportFile 转成中文错误；带引号换行的正常 CSV 通过；
 * - 文件字节超限（小上限注入）→ /文件过大/。
 */
import { closeSync, mkdtempSync, openSync, rmSync, truncateSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '' },
  dialog: { showSaveDialog: vi.fn(), showOpenDialog: vi.fn() }
}));

import { issueFileToken } from '@main/services/fileAccessToken';
import {
  assertImportFileSize,
  MAX_IMPORT_FILE_BYTES,
  MAX_IMPORT_ROWS,
  parseImportFile,
  type ImportLimits
} from '@main/ipc/handlers/questionHandlers';
import { countJsonTopLevelItems } from '@main/services/importTextScan';
import { CsvRowLimitError, parseCsv } from '@main/services/csv';

const SENDER = 7;
let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-import-limits-'));
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function makeFile(name: string, content: string): string {
  const file = path.join(tmpDir, name);
  writeFileSync(file, content, 'utf8');
  return file;
}

function parse(file: string, limits?: ImportLimits): ReturnType<typeof parseImportFile> {
  const token = issueFileToken(file, SENDER);
  return limits === undefined
    ? parseImportFile({ path: file, fileToken: token }, SENDER)
    : parseImportFile({ path: file, fileToken: token }, SENDER, limits);
}

function jsonRow(index: number): Record<string, unknown> {
  return {
    stem: `导入上限测试题 ${index}`,
    type: 'single_choice',
    module: 'verbal',
    options: { A: '甲', B: '乙' },
    correctAnswer: ['A']
  };
}

describe('S-10 文件大小上限', () => {
  it('MAX_IMPORT_FILE_BYTES 为 64MB；assertImportFileSize 边界：等于通过、超 1 字节拒绝', () => {
    expect(MAX_IMPORT_FILE_BYTES).toBe(64 * 1024 * 1024);
    expect(MAX_IMPORT_ROWS).toBe(500_000);
    expect(() => assertImportFileSize(MAX_IMPORT_FILE_BYTES)).not.toThrow();
    expect(() => assertImportFileSize(MAX_IMPORT_FILE_BYTES + 1)).toThrow(/文件过大（/);
    expect(() => assertImportFileSize(101, 100)).toThrow(/上限/);
  });

  it('逻辑大小 64MB+1 的文件在 readFileSync 之前被拒绝（truncate 造超限文件，不占内存）', () => {
    const file = makeFile('huge.json', '[]');
    truncateSync(file, MAX_IMPORT_FILE_BYTES + 1);
    const startedAt = Date.now();
    expect(() => parse(file)).toThrow(/文件过大/);
    expect(Date.now() - startedAt).toBeLessThan(2000);
  });

  it('逻辑大小恰好等于上限的文件不被大小检查拒绝（内容是 [] + 尾随空格，正常返回 0 条）', () => {
    const file = path.join(tmpDir, 'edge.json');
    // 尾部用空格补到恰好 64MB（JSON 允许尾随空白），验证「等于上限通过」
    const fd = openSync(file, 'w');
    writeSync(fd, '[]');
    const chunk = Buffer.alloc(1024 * 1024, 0x20);
    let remaining = MAX_IMPORT_FILE_BYTES - 2;
    while (remaining > 0) {
      const size = Math.min(remaining, chunk.length);
      writeSync(fd, chunk, 0, size);
      remaining -= size;
    }
    closeSync(fd);
    const result = parse(file);
    expect(result.format).toBe('json');
    expect(result.totalCount).toBe(0);
  });
});

describe('S-10 JSON 顶层元素零解析预扫描 countJsonTopLevelItems', () => {
  it('空数组 / 普通数组 / 字符串内括号逗号 / 嵌套对象 / 尾部标量', () => {
    expect(countJsonTopLevelItems('[]', 10)).toBe(0);
    expect(countJsonTopLevelItems('[{"a":"x,y"},{"b":[1,2]}]', 10)).toBe(2);
    expect(countJsonTopLevelItems('[ "a\\"b", 1, true ]', 10)).toBe(3);
    expect(countJsonTopLevelItems('[{"s":"[}]\\"[{,"},{"t":"]"}]', 10)).toBe(2);
    expect(countJsonTopLevelItems('  [1, "x]y", {"k": [2, 3]}]  ', 10)).toBe(3);
  });

  it('非数组返回 -1；带 BOM 正常计数；超过 stopAfter 立即返回大于 stopAfter 的值', () => {
    expect(countJsonTopLevelItems('{"a":1}', 10)).toBe(-1);
    expect(countJsonTopLevelItems('"just a string"', 10)).toBe(-1);
    expect(countJsonTopLevelItems('\uFEFF[1,2,3]', 10)).toBe(3);
    const big = `[${Array.from({ length: 5000 }, (_, i) => JSON.stringify(jsonRow(i))).join(',')}]`;
    const startedAt = Date.now();
    expect(countJsonTopLevelItems(big, 2)).toBe(3);
    expect(countJsonTopLevelItems(big, 10_000)).toBe(5000);
    expect(Date.now() - startedAt).toBeLessThan(2000);
  });
});

describe('S-10 parseImportFile 行数上限', () => {
  it('JSON 超过 maxRows：在解析前拒绝（小上限注入）', () => {
    const rows = [jsonRow(1), jsonRow(2), jsonRow(3)];
    const file = makeFile('three.json', JSON.stringify(rows));
    expect(() => parse(file, { maxFileBytes: 1024 * 1024, maxRows: 2 })).toThrow(
      /题目数量过多（超过 2 条上限）/
    );
  });

  it('JSON 恰好等于 maxRows：正常解析为 2 条 DTO', () => {
    const file = makeFile('two.json', JSON.stringify([jsonRow(1), jsonRow(2)]));
    const result = parse(file, { maxFileBytes: 1024 * 1024, maxRows: 2 });
    expect(result.format).toBe('json');
    expect(result.totalCount).toBe(2);
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0]?.stem).toBe('导入上限测试题 1');
  });

  it('CSV 超过 maxRows：解析过程中立即中止并转换为中文错误', () => {
    const csv = [
      '题干,题型,模块,选项A,选项B,答案',
      '题1,single_choice,verbal,甲,乙,A',
      '题2,single_choice,verbal,甲,乙,A',
      '题3,single_choice,verbal,甲,乙,A'
    ].join('\n');
    const file = makeFile('three.csv', csv);
    expect(() => parse(file, { maxFileBytes: 1024 * 1024, maxRows: 2 })).toThrow(
      /CSV 行数过多（超过 2 行上限）/
    );
  });

  it('CSV 恰好 maxRows（含引号内换行）正常解析', () => {
    const csv = [
      '题干,题型,模块,选项A,选项B,答案',
      '"第一行\n第二行",single_choice,verbal,甲,乙,A',
      '题2,single_choice,verbal,甲,乙,A'
    ].join('\n');
    const file = makeFile('two.csv', csv);
    const result = parse(file, { maxFileBytes: 1024 * 1024, maxRows: 2 });
    expect(result.format).toBe('csv');
    expect(result.totalCount).toBe(2);
  });

  it('文件字节超过注入上限：在读取前拒绝', () => {
    const file = makeFile('bytes.json', JSON.stringify([jsonRow(1)]));
    expect(() => parse(file, { maxFileBytes: 20, maxRows: 10 })).toThrow(/文件过大/);
  });

  it('parseCsv 直接调用：maxRows 超限抛 CsvRowLimitError，不传 options 行为不变', () => {
    const text = 'a,b\n1,2\n3,4';
    expect(() => parseCsv(text, { maxRows: 2 })).toThrow(CsvRowLimitError);
    expect(parseCsv(text, { maxRows: 3 })).toHaveLength(3);
    expect(parseCsv(text)).toHaveLength(3);
  });
});
