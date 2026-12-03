/**
 * tests/questionExport.test.ts — 题库导出（JSON / CSV）链路测试。
 *
 * 覆盖：
 * 1) JSON 导出 DTO 可被导入端 jsonValueToDto 逐项还原（选择题答案为数组、年份/材料/标签）；
 * 2) CSV 的逗号/引号/换行转义、BOM/CRLF、标签顿号分隔，并能被 csv.ts 反向解析成 DTO；
 * 3) scope=filtered 与 question:list 同口径（buildListFilters）；
 * 4) handler 的 savedPath/count 语义（真实 SQLite + mock 保存对话框）。
 * 5) CSV >6 选项的明确报错（导入端只支持 optionA..F）。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';

const { showSaveDialogMock } = vi.hoisted(() => ({ showSaveDialogMock: vi.fn() }));

vi.mock('electron', () => ({
  dialog: { showSaveDialog: showSaveDialogMock }
}));

import { closeDb, getDb } from '@main/db/client';
import { saveQuestion } from '@main/services/questionService';
import {
  EXPORT_CSV_HEADERS,
  buildExportCsv,
  buildExportJson,
  listQuestionsForExport,
  questionsToExportDtos,
  streamExportCsv,
  streamExportJson,
  suggestExportCsvMapping,
  type ExportQuestionRow,
  type QuestionExportDto
} from '@main/services/questionExport';
import { csvRowsToDtos, jsonValueToDto, parseCsv } from '@main/services/csv';
import { exportQuestionsToFile, questionHandlers } from '@main/ipc/handlers/questionHandlers';
import { issueFileToken } from '@main/services/fileAccessToken';
import type { SaveQuestionReq } from '@main/ipc/contract';

const STEM_CHOICE = 'JSON 往返：下列说法正确的一项是？';
const STEM_MULTI = '多选："引号"、逗号,与换行\n第二行的题干';
const STEM_TRUE_FALSE = '判断：地球是圆的。';
const STEM_FILL = '填空：1+1=____';
const STEM_FILTERED = '筛选专用：数量关系题';

const MATERIAL = '共享材料第一段\n第二段，含逗号与"引号"';

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-export-test-'));
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'test.db');
  seedQuestions();
});

afterAll(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  rmSync(tmpDir, { recursive: true, force: true });
});

function makeReq(overrides: Partial<SaveQuestionReq> & { stem: string }): SaveQuestionReq {
  return {
    type: 'single_choice',
    options: { A: '甲', B: '乙' },
    correctAnswer: ['A'],
    explanation: '',
    module: 'verbal',
    subModule: '',
    difficulty: 3,
    source: '',
    year: null,
    cognitiveLevel: null,
    material: null,
    groupId: null,
    tags: [],
    ...overrides
  };
}

function mustSave(req: SaveQuestionReq): void {
  const result = saveQuestion(getDb(), req);
  if (result === 'duplicate') throw new Error(`测试数据意外重复：${req.stem}`);
}

function seedQuestions(): void {
  mustSave(
    makeReq({
      stem: STEM_CHOICE,
      type: 'single_choice',
      options: { A: '甲', B: '乙', C: '丙', D: '丁' },
      correctAnswer: ['B'],
      explanation: '解析：选 B，注意逗号,引号"与换行\n第二行',
      module: 'verbal',
      subModule: '主旨概括',
      difficulty: 2,
      source: '测试卷·2024',
      year: 2024,
      cognitiveLevel: 'understand',
      material: MATERIAL,
      groupId: 'group-json-1',
      tags: ['标签甲', '标签乙']
    })
  );
  mustSave(
    makeReq({
      stem: STEM_MULTI,
      type: 'multiple_choice',
      options: { A: '选项甲', B: '选项乙', C: '选项丙', D: '选项丁' },
      correctAnswer: ['A', 'C'],
      explanation: '多选解析：A、C',
      module: 'judgment',
      subModule: '逻辑判断',
      difficulty: 4,
      source: '导出测试卷',
      year: null,
      tags: ['多选', '含逗号,标签']
    })
  );
  mustSave(
    makeReq({
      stem: STEM_TRUE_FALSE,
      type: 'true_false',
      options: null,
      correctAnswer: '对',
      explanation: '地球是球体。',
      module: 'common_knowledge',
      subModule: '地理常识',
      tags: ['常识']
    })
  );
  mustSave(
    makeReq({
      stem: STEM_FILL,
      type: 'fill_blank',
      options: null,
      correctAnswer: '2',
      module: 'quantitative',
      subModule: '数字运算',
      tags: []
    })
  );
  mustSave(
    makeReq({
      stem: STEM_FILTERED,
      type: 'single_choice',
      options: { A: '甲', B: '乙', C: '丙', D: '丁' },
      correctAnswer: ['D'],
      module: 'quantitative',
      subModule: '行程问题',
      tags: ['筛选']
    })
  );
}

describe('JSON 导出（QuestionImportDto 往返）', () => {
  it('DTO 字段与导入端逐项一致，选择题答案为数组', () => {
    const all = listQuestionsForExport(getDb());
    expect(all).toHaveLength(5);

    for (const dto of all) {
      // jsonValueToDto 是 import:parseFile 对 JSON 数组逐条校验的实际入口
      const round = jsonValueToDto(dto, 0);
      expect(round.type).toBe(dto.type);
      expect(round.stem).toBe(dto.stem);
      expect(round.options).toEqual(dto.options);
      expect(round.correctAnswer).toEqual(dto.correctAnswer);
      expect(round.explanation).toBe(dto.explanation);
      expect(round.module).toBe(dto.module);
      expect(round.subModule).toBe(dto.subModule);
      expect(round.difficulty).toBe(dto.difficulty);
      expect(round.source).toBe(dto.source);
      expect(round.year).toBe(dto.year);
      expect(round.cognitiveLevel ?? null).toBe(dto.cognitiveLevel ?? null);
      // 导入 DTO 用 undefined 表示「无材料/无题组」，导出用 null，二者在落库时等价
      expect(round.material ?? null).toBe(dto.material);
      expect(round.groupId ?? null).toBe(dto.groupId);
      expect(round.tags).toEqual(dto.tags);
    }

    const single = all.find((d) => d.stem === STEM_CHOICE);
    expect(single?.correctAnswer).toEqual(['B']);
    expect(single?.tags).toEqual(expect.arrayContaining(['标签甲', '标签乙']));
    expect(single?.material).toBe(MATERIAL);
    expect(single?.groupId).toBe('group-json-1');

    const multi = all.find((d) => d.stem === STEM_MULTI);
    expect(Array.isArray(multi?.correctAnswer)).toBe(true);
    expect(multi?.correctAnswer).toEqual(['A', 'C']);

    const tf = all.find((d) => d.stem === STEM_TRUE_FALSE);
    expect(tf?.correctAnswer).toBe('对');
    expect(tf?.year).toBeNull();
  });

  it('buildExportJson 带 BOM 且为合法 JSON 数组', () => {
    const all = listQuestionsForExport(getDb());
    const text = buildExportJson(all);
    expect(text.startsWith('\uFEFF')).toBe(true);
    const parsed = JSON.parse(text.slice(1)) as unknown[];
    expect(parsed).toHaveLength(all.length);
  });
  it('streamExportJson 与 buildExportJson 内容等价（流式不改变导入格式）', () => {
    const all = listQuestionsForExport(getDb());
    let streamed = '';
    const written = streamExportJson(getDb(), undefined, (chunk) => {
      streamed += chunk;
    });
    expect(written).toBe(all.length);
    expect(streamed.charCodeAt(0)).toBe(0xfeff);
    expect(JSON.parse(streamed.slice(1))).toEqual(JSON.parse(buildExportJson(all).slice(1)));
  });
});

describe('CSV 导出（转义 + 反向解析）', () => {
  it('逗号/双引号/换行正确转义，BOM + CRLF，表头固定', () => {
    const all = listQuestionsForExport(getDb());
    const multi = all.find((d) => d.stem === STEM_MULTI);
    const single = all.find((d) => d.stem === STEM_CHOICE);
    expect(multi).toBeDefined();
    expect(single).toBeDefined();

    const csv = buildExportCsv([multi as QuestionExportDto, single as QuestionExportDto]);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('\r\n');

    const rows = parseCsv(csv);
    expect(rows[0]).toEqual([...EXPORT_CSV_HEADERS]);
    expect(rows).toHaveLength(3);

    const multiRow = rows.find((row) => row[1] === STEM_MULTI);
    expect(multiRow).toBeDefined();
    // 引号翻倍 + 引号包裹后仍能完整还原（含逗号与换行）
    expect(multiRow?.[1]).toBe(STEM_MULTI);
    // 多选答案用逗号分隔，导入端按 [\s、,，/+|] 拆分可还原
    expect(multiRow?.[8]).toBe('A,C');
    // 标签按导入端识别的顿号分隔；标签自身的逗号不受影响（标签顺序由 SQLite 排序决定）
    const tagColumn = EXPORT_CSV_HEADERS.indexOf('tags');
    expect(multiRow?.[tagColumn]?.split('、').sort()).toEqual(['多选', '含逗号,标签'].sort());
    // 溯源列：externalId / region 必须导出，重新导入才能命中内容包原指纹
    const externalIdColumn = EXPORT_CSV_HEADERS.indexOf('externalId');
    const regionColumn = EXPORT_CSV_HEADERS.indexOf('region');
    expect(externalIdColumn).toBeGreaterThan(0);
    expect(regionColumn).toBeGreaterThan(0);

    const singleRow = rows.find((row) => row[1] === STEM_CHOICE);
    expect(singleRow?.[8]).toBe('B');
    expect(singleRow?.[16]).toBe(MATERIAL);
    expect(singleRow?.[17]).toBe('group-json-1');
    expect(singleRow?.[15]).toBe('understand');
    expect(singleRow?.[14]).toBe('2024');
  });

  it('导出 CSV 能通过导入端映射/解析还原为 DTO', () => {
    const all = listQuestionsForExport(getDb());
    const csv = buildExportCsv(all);
    const rows = parseCsv(csv);
    const headers = rows[0] ?? [];

    const mapping = suggestExportCsvMapping(headers);
    expect(mapping['correctAnswer']).toBe('correct_answer');
    expect(mapping['subModule']).toBe('sub_module');
    expect(mapping['cognitiveLevel']).toBe('cognitive_level');
    expect(mapping['groupId']).toBe('group_id');
    expect(mapping['optionA']).toBe('option_a');
    expect(mapping['tags']).toBe('tags');

    const mapped = csvRowsToDtos(rows, mapping);
    expect(mapped.errors).toEqual([]);
    expect(mapped.rows).toHaveLength(all.length);

    const multi = mapped.rows.find((d) => d.stem === STEM_MULTI);
    expect(multi?.type).toBe('multiple_choice');
    expect(multi?.correctAnswer).toEqual(['A', 'C']);
    expect(multi?.options).toEqual({ A: '选项甲', B: '选项乙', C: '选项丙', D: '选项丁' });
    expect(multi?.tags).toEqual(expect.arrayContaining(['多选', '含逗号,标签']));

    const single = mapped.rows.find((d) => d.stem === STEM_CHOICE);
    expect(single?.type).toBe('single_choice');
    // CSV 导入端对单选返回单字母字符串（与题库判分兼容）
    expect(single?.correctAnswer).toBe('B');
    expect(single?.material).toBe(MATERIAL);
    expect(single?.groupId).toBe('group-json-1');
    expect(single?.year).toBe(2024);
    expect(single?.cognitiveLevel).toBe('understand');

    const tf = mapped.rows.find((d) => d.stem === STEM_TRUE_FALSE);
    expect(tf?.correctAnswer).toBe('对');
  });

  it('导出的 CSV 文件可被 import:parseFile 自动识别（端到端映射）', async () => {
    const all = listQuestionsForExport(getDb());
    const csvPath = path.join(tmpDir, '自动映射导出.csv');
    writeFileSync(csvPath, buildExportCsv(all), 'utf-8');

    const parseFile = questionHandlers['import:parseFile'];
    expect(parseFile).toBeDefined();
    const preview = await parseFile!(
      { path: csvPath, fileToken: issueFileToken(csvPath, 7) },
      { sender: { id: 7 } } as unknown as IpcMainInvokeEvent
    );
    expect(preview.format).toBe('csv');
    expect(preview.totalCount).toBe(all.length);
    expect(preview.parseErrors).toEqual([]);
    expect(preview.suggestedMapping?.['correctAnswer']).toBe('correct_answer');
    expect(preview.suggestedMapping?.['subModule']).toBe('sub_module');
    expect(preview.suggestedMapping?.['cognitiveLevel']).toBe('cognitive_level');
    expect(preview.suggestedMapping?.['groupId']).toBe('group_id');
  });

  it('纯函数 questionsToExportDtos 统一答案形态并保留标签', () => {
    const rows: ExportQuestionRow[] = [
      {
        id: 'q-synthetic',
        type: 'single_choice',
        stem: '合成题',
        options: { A: 'a', B: 'b' },
        correctAnswer: 'B',
        explanation: '',
        module: 'verbal',
        subModule: '',
        difficulty: 3,
        source: '',
        year: null,
        cognitiveLevel: null,
        material: null,
        groupId: null,
        externalId: '900001',
        region: '国考',
        fingerprint: 'fp-stable-900001'
      }
    ];
    const dtos = questionsToExportDtos(rows, new Map([['q-synthetic', ['标签一', '标签二']]]));
    expect(dtos[0]?.correctAnswer).toEqual(['B']);
    expect(dtos[0]?.tags).toEqual(['标签一', '标签二']);
    expect(dtos[0]?.material).toBeNull();
    expect(dtos[0]?.groupId).toBeNull();
    // 溯源字段必须保留：重新导入时 fingerprintKey=externalId 才能命中内容包原指纹
    expect(dtos[0]?.externalId).toBe('900001');
    expect(dtos[0]?.fingerprintKey).toBe('900001');
    expect(dtos[0]?.dedupeKey).toBe('fp-stable-900001');
    expect(dtos[0]?.region).toBe('国考');
  });

  it('选项超过 A-F 时 CSV 明确报错（导入端只认 option_a..option_f）', () => {
    const dto: QuestionExportDto = {
      type: 'single_choice',
      stem: '七个选项的题',
      options: { A: 'a', B: 'b', C: 'c', D: 'd', E: 'e', F: 'f', G: 'g' },
      correctAnswer: ['A'],
      explanation: '',
      module: 'verbal',
      subModule: '',
      difficulty: 3,
      source: '',
      year: null,
      cognitiveLevel: undefined,
      material: null,
      groupId: null,
      tags: []
    };
    expect(() => buildExportCsv([dto])).toThrow(/最多支持 A-F/);
  });
  it('streamExportCsv 与 buildExportCsv 内容等价（流式不改变 CSV 转义）', () => {
    const all = listQuestionsForExport(getDb());
    let streamed = '';
    const written = streamExportCsv(getDb(), undefined, (chunk) => {
      streamed += chunk;
    });
    expect(written).toBe(all.length);
    expect(streamed.charCodeAt(0)).toBe(0xfeff);
    expect(parseCsv(streamed)).toEqual(parseCsv(buildExportCsv(all)));
  });
});

describe('scope=filtered 与列表筛选同口径', () => {
  it('只导出符合 module 筛选的题', () => {
    const all = listQuestionsForExport(getDb());
    const filtered = listQuestionsForExport(getDb(), { modules: ['quantitative'] });

    const expected = all.filter((dto) => dto.module === 'quantitative');
    expect(filtered.map((dto) => dto.stem).sort()).toEqual(
      expected.map((dto) => dto.stem).sort()
    );
    expect(filtered.every((dto) => dto.module === 'quantitative')).toBe(true);
    expect(filtered.map((dto) => dto.stem)).toContain(STEM_FILTERED);
    expect(filtered.map((dto) => dto.stem)).not.toContain(STEM_CHOICE);
  });

  it('关键词筛选同样生效', () => {
    const filtered = listQuestionsForExport(getDb(), { keyword: '筛选专用' });
    expect(filtered.map((dto) => dto.stem)).toEqual([STEM_FILTERED]);
  });
});

describe('question:export handler（mock 保存对话框）', () => {
  it('成功写入文件返回 savedPath/count；取消返回 null 且不写文件', async () => {
    const outPath = path.join(tmpDir, '题库导出.json');
    showSaveDialogMock.mockResolvedValueOnce({ canceled: false, filePath: outPath });

    const expectedCount = listQuestionsForExport(getDb()).length;
    const result = await exportQuestionsToFile({ format: 'json', scope: 'all' });
    expect(result).toEqual({ savedPath: outPath, count: expectedCount });

    const text = readFileSync(outPath, 'utf-8');
    expect(text.startsWith('\uFEFF')).toBe(true);
    expect(JSON.parse(text.slice(1)) as unknown[]).toHaveLength(expectedCount);

    // 默认文件名与过滤器
    const firstDialog = showSaveDialogMock.mock.calls[0]?.[0] as {
      defaultPath: string;
      filters: Array<{ name: string; extensions: string[] }>;
    };
    expect(firstDialog.defaultPath).toMatch(/^公考小究-题库-\d{8}-\d{4}\.json$/);
    expect(firstDialog.filters).toEqual([{ name: 'JSON', extensions: ['json'] }]);

    showSaveDialogMock.mockResolvedValueOnce({ canceled: true, filePath: undefined });
    const canceled = await exportQuestionsToFile({ format: 'csv', scope: 'all' });
    expect(canceled).toEqual({ savedPath: null, count: expectedCount });

    const csvDialog = showSaveDialogMock.mock.calls[1]?.[0] as {
      defaultPath: string;
      filters: Array<{ name: string; extensions: string[] }>;
    };
    expect(csvDialog.defaultPath).toMatch(/^公考小究-题库-\d{8}-\d{4}\.csv$/);
    expect(csvDialog.filters).toEqual([{ name: 'CSV', extensions: ['csv'] }]);
  });

  it('scope=filtered 时按 filters 导出', async () => {
    const outPath = path.join(tmpDir, '筛选导出.json');
    showSaveDialogMock.mockResolvedValueOnce({ canceled: false, filePath: outPath });

    const result = await exportQuestionsToFile({
      format: 'json',
      scope: 'filtered',
      filters: { modules: ['quantitative'] }
    });
    expect(result.savedPath).toBe(outPath);
    expect(result.count).toBe(
      listQuestionsForExport(getDb(), { modules: ['quantitative'] }).length
    );
    expect(result.count).toBeLessThan(listQuestionsForExport(getDb()).length);
  });
});
