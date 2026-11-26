/**
 * ipc/handlers/questionHandlers.ts — 题库 / 标签 / 导入相关 handler（提示词 2/3）。
 * 每个函数签名与 IpcContract 严格对齐；导入进度经 event.sender 推送。
 */
import type { IpcMainInvokeEvent } from 'electron';
import { readFileSync, existsSync } from 'node:fs';
import type { IpcContract } from '../contract';
import type { ImportProgress } from '@shared/types';
import {
  deleteQuestions,
  getQuestionDetail,
  getQuestionHistory,
  listQuestions,
  mergeDuplicates,
  createTag,
  listTags,
  saveQuestion
} from '@main/services/questionService';
import { executeImport, scanDuplicates } from '@main/services/importer';
import { stageCsvContent, stageJsonRows, peekStaged, takeStagedCsv, takeStagedJson } from '@main/services/importStaging';
import {
  csvRowsToDtos,
  jsonValueToDto,
  parseCsv,
  suggestMapping
} from '@main/services/csv';
import { getDb } from '@main/db/client';
import { IMPORT_PREVIEW_LIMIT } from '@shared/constants';
import type { QuestionImportDto } from '@shared/types';

type Handler<K extends keyof IpcContract> = (
  payload: IpcContract[K]['req'],
  event: IpcMainInvokeEvent
) => Promise<IpcContract[K]['res']> | IpcContract[K]['res'];

export const questionHandlers: Partial<{
  [K in keyof IpcContract]: Handler<K>;
}> = {
  'question:list': (payload) => {
    return listQuestions(getDb(), payload);
  },

  'question:detail': (payload) => {
    const detail = getQuestionDetail(getDb(), payload.id);
    if (detail === null) throw new Error(`题目不存在: ${payload.id}`);
    return detail;
  },

  'question:save': (payload) => {
    const ctx = getDb();
    const result = saveQuestion(ctx, payload);
    if (result === 'duplicate') {
      throw new Error('题库中已存在相同题干的题目（查重指纹冲突）');
    }
    return result;
  },

  'question:delete': (payload) => {
    return { deleted: deleteQuestions(getDb(), payload.ids) };
  },

  'question:history': (payload) => {
    return getQuestionHistory(getDb(), payload.id);
  },

  'question:dedupeScan': () => {
    return { groups: scanDuplicates(getDb()) };
  },

  'question:mergeDuplicates': (payload) => {
    mergeDuplicates(getDb(), payload.keepId, payload.removeIds);
    return { ok: true };
  },

  'tag:list': () => {
    return { tags: listTags(getDb()) };
  },

  'tag:create': (payload) => {
    return { tag: createTag(getDb(), payload.name, payload.category) };
  },

  'import:parseFile': (payload) => {
    if (!existsSync(payload.path)) {
      throw new Error(`文件不存在: ${payload.path}`);
    }
    // 剥离 UTF-8 BOM：Windows 记事本保存的 JSON 会因 BOM 解析失败、CSV 首列表头会被污染
    const content = readFileSync(payload.path, 'utf-8').replace(/^\uFEFF/, '');
    const fileName = payload.path.split(/[\\/]/).pop() ?? payload.path;
    const lower = payload.path.toLowerCase();
    if (lower.endsWith('.json')) {
      // JSON 导入：解析为 DTO 列表，逐条收集错误；完整 rows 留在主进程暂存区
      let parsed: unknown;
      try {
        parsed = JSON.parse(content);
      } catch (error) {
        throw new Error(`JSON 解析失败: ${error instanceof Error ? error.message : String(error)}`);
      }
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const rows: QuestionImportDto[] = [];
      const parseErrors: Array<{ index: number; reason: string }> = [];
      for (let i = 0; i < list.length; i += 1) {
        const item = list[i];
        try {
          rows.push(jsonValueToDto(item, i));
        } catch (error) {
          parseErrors.push({
            index: i,
            reason: error instanceof Error ? error.message : String(error)
          });
        }
      }
      const token = stageJsonRows(rows, fileName);
      return {
        format: 'json',
        rows: rows.slice(0, IMPORT_PREVIEW_LIMIT),
        totalCount: rows.length,
        stagingToken: token,
        csvColumns: [],
        suggestedMapping: null,
        parseErrors
      };
    }

    // CSV 导入：解析 -> 建议列映射；原文进暂存区（重映射时现场重解析，不存双份 rows）
    const rowsRaw = parseCsv(content);
    const headers = rowsRaw[0] ?? [];
    const mapping = suggestMapping(headers);
    const mapped = csvRowsToDtos(rowsRaw, mapping);
    const token = stageCsvContent(content, fileName);
    return {
      format: 'csv',
      rows: mapped.rows.slice(0, IMPORT_PREVIEW_LIMIT),
      totalCount: mapped.rows.length,
      stagingToken: token,
      csvColumns: headers,
      suggestedMapping: mapping,
      parseErrors: mapped.errors
    };
  },

  'import:remapCsv': (payload) => {
    // 用户在向导中调整列映射后，按最终映射在主进程侧重新解析（只回传预览）
    const staged = peekStaged(payload.stagingToken);
    if (staged === null || staged.kind !== 'csv') {
      throw new Error('暂存的 CSV 数据不存在或已过期，请重新选择文件');
    }
    const rowsRaw = parseCsv(staged.content);
    const headers = rowsRaw[0] ?? [];
    const mapped = csvRowsToDtos(rowsRaw, payload.mapping);
    return {
      format: 'csv',
      rows: mapped.rows.slice(0, IMPORT_PREVIEW_LIMIT),
      totalCount: mapped.rows.length,
      stagingToken: payload.stagingToken,
      csvColumns: headers,
      suggestedMapping: payload.mapping,
      parseErrors: mapped.errors
    };
  },

  'import:execute': (payload, event) => {
    const ctx = getDb();
    const sendProgress = (progress: ImportProgress): void => {
      if (!event.sender.isDestroyed()) {
        event.sender.send('import:progress', progress);
      }
    };
    // 凭令牌在主进程侧取回完整数据（取出即释放），渲染层从不中转大数组
    const staged = peekStaged(payload.stagingToken);
    if (staged === null) {
      throw new Error('导入暂存数据不存在或已过期，请重新选择文件');
    }
    let dtos: QuestionImportDto[];
    if (staged.kind === 'json') {
      const rows = takeStagedJson(payload.stagingToken);
      dtos = rows ?? [];
    } else {
      if (payload.mapping === undefined) {
        throw new Error('CSV 导入需要提供列映射（mapping）');
      }
      const content = takeStagedCsv(payload.stagingToken);
      if (content === null) {
        throw new Error('导入暂存数据不存在或已过期，请重新选择文件');
      }
      dtos = csvRowsToDtos(parseCsv(content), payload.mapping).rows;
    }
    const summary = executeImport(ctx, dtos, payload.strategy, sendProgress);
    return summary;
  }
};
