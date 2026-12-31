/**
 * ipc/handlers/questionHandlers.ts — 题库 / 标签 / 导入相关 handler（提示词 2/3）。
 * 每个函数签名与 IpcContract 严格对齐；导入进度经 event.sender 推送。
 */
import type { IpcMainInvokeEvent } from 'electron';
import { dialog } from 'electron';
import { readFileSync, existsSync, statSync, openSync, writeSync, fsyncSync, closeSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { ExportQuestionsReq, ExportQuestionsRes, IpcContract } from '../contract';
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
import {
  countQuestionsForExport,
  streamExportCsv,
  streamExportJson,
  suggestExportCsvMapping
} from '@main/services/questionExport';
import { executeImportAsync, scanDuplicates, listImportBatches, deleteImportBatch } from '@main/services/importer';
import { deleteQuestions as deleteQuestionsService } from '@main/services/questionService';
import { stageCsvContent, stageJsonRows, peekStaged, takeStagedCsv, takeStagedJson } from '@main/services/importStaging';
import { consumeFileToken } from '@main/services/fileAccessToken';
import {
  CsvRowLimitError,
  csvRowsToDtos,
  jsonValueToDto,
  parseCsv
} from '@main/services/csv';
import { countJsonTopLevelItems } from '@main/services/importTextScan';
import { getDb } from '@main/db/client';
import { latestRepairLogs, repairQuestionIfNeeded } from '@main/services/sourceLibraryService';
import { IMPORT_PREVIEW_LIMIT } from '@shared/constants';
import { scheduleUserDataExport } from '@main/services/userDataService';
import type { QuestionImportDto } from '@shared/types';

type Handler<K extends keyof IpcContract> = (
  payload: IpcContract[K]['req'],
  event: IpcMainInvokeEvent
) => Promise<IpcContract[K]['res']> | IpcContract[K]['res'];

/**
 * 手动导入文件大小上限（S-10：原 256MB 经 readFileSync + JSON.parse 可膨胀到 1–2GB 堆导致
 * 主进程 OOM）。再大请使用内容包（分片 + 惰性加载 + 逐片校验）。
 */
export const MAX_IMPORT_FILE_BYTES = 64 * 1024 * 1024;
/** 单次手动导入行数上限：JSON.parse 后整棵对象树都在主进程内存里（解析前预检 + 解析后兜底） */
export const MAX_IMPORT_ROWS = 500_000;

export interface ImportLimits {
  maxFileBytes: number;
  maxRows: number;
}

export const DEFAULT_IMPORT_LIMITS: ImportLimits = {
  maxFileBytes: MAX_IMPORT_FILE_BYTES,
  maxRows: MAX_IMPORT_ROWS
};

/** 解析前字节上限检查（纯函数，可单测） */
export function assertImportFileSize(size: number, limit: number = MAX_IMPORT_FILE_BYTES): void {
  if (size > limit) {
    throw new Error(
      `文件过大（${(size / 1024 / 1024).toFixed(1)} MB > ${limit / 1024 / 1024} MB 上限）。` +
        '请先拆分文件，或把题库制作成内容包后从「内容包」导入（分片校验，内存占用可控）。'
    );
  }
}

/** 导出文件名时间戳：YYYYMMDD-HHmm（本地时区，用户看到的时间） */
function exportTimestamp(date: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(
    date.getHours()
  )}${pad(date.getMinutes())}`;
}

/**
 * E2E fixture 目录前缀校验（P3-10）。
 *
 * 自动化脚本无法操作原生文件对话框，因此 `GONGKAO_E2E=1` 时允许固定 token 跳过
 * 单次凭证校验。但「跳过凭证」不能让渲染层读取**任意**本地文件：生产构建若误带该
 * 环境变量（或用户环境被污染），被注入的渲染层就能用公开的固定 token 探测磁盘上的
 * 任意 JSON/CSV。所以 e2e 分支必须同时满足：
 *   1. `GONGKAO_E2E=1`；
 *   2. `GONGKAO_E2E_FIXTURE_DIR` 已指定（未指定则直接拒绝，不退回旧行为）；
 *   3. 目标路径经 `path.resolve` 后确实落在该目录内。
 *
 * 边界处理（Windows 大小写不敏感）：
 * - 用 `path.relative` 判断包含关系，而不是字符串 `startsWith`：`C:\fx-evil` 相对
 *   `C:\fx` 得到 `..\fx-evil`，不会被误判为在目录内（`startsWith` 会命中）。
 * - Windows 下 `path.relative` 大小写不敏感（`C:\FX` vs `c:\fx` 得 `''`），
 *   与真实文件系统语义一致，不会把同一目录的不同大小写写法误判为越界。
 * - 相对结果为空字符串表示路径就是目录本身，不是文件，按越界拒绝。
 */
function resolveE2eFixturePath(candidate: string): string {
  const fixtureDir = process.env['GONGKAO_E2E_FIXTURE_DIR'] ?? '';
  if (fixtureDir.trim() === '') {
    throw new Error(
      'E2E 模式未配置 fixture 目录（GONGKAO_E2E_FIXTURE_DIR），已拒绝读取任意本地文件'
    );
  }
  const base = path.resolve(fixtureDir);
  const resolved = path.resolve(candidate);
  const relative = path.relative(base, resolved);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`E2E 模式下只允许读取 fixture 目录内的文件：${candidate}`);
  }
  return resolved;
}

type ParseFileReq = IpcContract['import:parseFile']['req'];
type ParseFileRes = IpcContract['import:parseFile']['res'];

/**
 * 手动导入解析（S-10）：文件大小上限在 readFileSync 之前生效；JSON 行数在 JSON.parse
 * 之前用零解析扫描预检；CSV 行数在解析过程中超限即抛错。导出供测试注入更小的 limits。
 */
export function parseImportFile(
  payload: ParseFileReq,
  senderId: number,
  limits: ImportLimits = DEFAULT_IMPORT_LIMITS
): ParseFileRes {
  // E2E 脚本无法操作原生文件对话框，显式测试模式下才允许固定 fixture token；
  // 生产运行（未设置 GONGKAO_E2E）必须走主进程 dialog 签发的单次凭证。
  // e2e 分支同时受 fixture 目录白名单约束（见 resolveE2eFixturePath），
  // 不再等于「跳过校验即可读任意路径」。
  const e2eFixtureToken =
    process.env['GONGKAO_E2E'] === '1' && payload.fileToken === 'e2e-fixture';
  if (e2eFixtureToken) {
    resolveE2eFixturePath(payload.path);
  } else {
    // 只允许读取主进程 dialog 刚签发凭证的那个文件，渲染层不能自行指定任意路径。
    consumeFileToken(payload.fileToken, payload.path, senderId);
  }
  if (!existsSync(payload.path)) {
    throw new Error(`文件不存在: ${payload.path}`);
  }
  const fileStat = statSync(payload.path);
  if (!fileStat.isFile()) {
    throw new Error(`不是普通文件: ${payload.path}`);
  }
  assertImportFileSize(fileStat.size, limits.maxFileBytes);
  // 剥离 UTF-8 BOM：Windows 记事本保存的 JSON 会因 BOM 解析失败、CSV 首列表头会被污染
  const content = readFileSync(payload.path, 'utf-8').replace(/^\uFEFF/, '');
  // TOCTOU 复核：stat 之后文件被替换/增长时，按实际读到的字节数再判一次
  assertImportFileSize(Buffer.byteLength(content, 'utf8'), limits.maxFileBytes);
  const fileName = payload.path.split(/[\\/]/).pop() ?? payload.path;
  const lower = payload.path.toLowerCase();
  if (lower.endsWith('.json')) {
    // S-10：解析前先统计顶层数组元素个数（O(1) 内存），超限不进入 JSON.parse
    const preCount = countJsonTopLevelItems(content, limits.maxRows);
    if (preCount > limits.maxRows) {
      throw new Error(`题目数量过多（超过 ${limits.maxRows} 条上限），请拆分文件后分批导入`);
    }
    // JSON 导入：解析为 DTO 列表，逐条收集错误；完整 rows 留在主进程暂存区
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch (error) {
      throw new Error(`JSON 解析失败: ${error instanceof Error ? error.message : String(error)}`);
    }
    const list = Array.isArray(parsed) ? parsed : [parsed];
    if (list.length > limits.maxRows) {
      throw new Error(
        `题目数量过多（${list.length} 条 > ${limits.maxRows} 条上限），请拆分文件后分批导入`
      );
    }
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
    const token = stageJsonRows(rows, fileName, fileStat.size, parseErrors);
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

  // CSV 导入：解析 -> 建议列映射；原文进暂存区（重映射时现场重解析，不存双份 rows）。
  // S-10：解析过程中超过行数上限立即抛错，不把超大 CSV 全部展开成二维数组。
  let rowsRaw: string[][];
  try {
    rowsRaw = parseCsv(content, { maxRows: limits.maxRows + 1 });
  } catch (error) {
    if (error instanceof CsvRowLimitError) {
      throw new Error(`CSV 行数过多（超过 ${limits.maxRows} 行上限），请拆分文件后分批导入`);
    }
    throw error;
  }
  if (rowsRaw.length > limits.maxRows + 1) {
    throw new Error(
      `CSV 行数过多（${rowsRaw.length - 1} 行 > ${limits.maxRows} 行上限），请拆分文件后分批导入`
    );
  }
  const headers = rowsRaw[0] ?? [];
  // 除常见别名外，额外识别本应用导出 CSV 使用的 camelCase 表头（correctAnswer 等），
  // 保证「导出 -> 重新导入」无需手工调整列映射。
  const mapping = suggestExportCsvMapping(headers);
  const mapped = csvRowsToDtos(rowsRaw, mapping);
  const token = stageCsvContent(content, fileName, fileStat.size);
  return {
    format: 'csv',
    rows: mapped.rows.slice(0, IMPORT_PREVIEW_LIMIT),
    totalCount: mapped.rows.length,
    stagingToken: token,
    csvColumns: headers,
    suggestedMapping: mapping,
    parseErrors: mapped.errors
  };
}

/**
 * 题库导出：COUNT -> 保存对话框 -> 流式写临时文件 -> fsync -> rename。
 *
 * 为什么不再「先序列化再弹框」：整库含大量 base64 图片，9,000 题一次性
 * JSON.stringify 会超过主进程 2GB 堆上限（实测 OOM）。现在内存只保留当前一题，
 * 用户点击取消时也完全不读题目内容（只做 COUNT）。
 * 写入先落到同目录临时文件，失败/CSV 不可表达时删除临时文件，绝不留下半截导出。
 * savedPath = null 表示用户取消（正常返回，不是错误）。
 */
export async function exportQuestionsToFile(
  payload: ExportQuestionsReq
): Promise<ExportQuestionsRes> {
  const scope = payload.scope ?? 'all';
  const filters = scope === 'filtered' ? payload.filters : undefined;
  const ctx = getDb();
  // count 必须在对话框前算：取消时也要返回数量；同时提前拦截超过上限的导出。
  const count = countQuestionsForExport(ctx, filters);
  const extension = payload.format;
  const result = await dialog.showSaveDialog({
    title: payload.format === 'json' ? '导出题库为 JSON' : '导出题库为 CSV',
    defaultPath: `公考小究-题库-${exportTimestamp()}.${extension}`,
    filters:
      payload.format === 'json'
        ? [{ name: 'JSON', extensions: ['json'] }]
        : [{ name: 'CSV', extensions: ['csv'] }]
  });
  const filePath = result.filePath;
  if (result.canceled || filePath === undefined) {
    return { savedPath: null, count };
  }

  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  let fd: number | null = null;
  try {
    fd = openSync(tempPath, 'w');
    const write = (chunk: string): void => {
      if (fd === null) throw new Error('导出文件已关闭');
      writeSync(fd, chunk, null, 'utf8');
    };
    const written =
      payload.format === 'json'
        ? streamExportJson(ctx, filters, write)
        : streamExportCsv(ctx, filters, write);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    if (written !== count) {
      throw new Error(`导出过程中题库发生变化（预期 ${count} 题，实际 ${written} 题），请重试`);
    }
    try {
      renameSync(tempPath, filePath);
    } catch (error) {
      // Windows 上目标文件被其它程序占用时 rename 会失败：先删旧文件再重试。
      // 临时文件已完整写入并 fsync，删除目标后立刻 rename，不会留下半截文件。
      if (existsSync(filePath)) {
        rmSync(filePath, { force: true });
        renameSync(tempPath, filePath);
      } else {
        throw error;
      }
    }
    return { savedPath: filePath, count: written };
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // 已关闭/无效句柄：继续清理临时文件
      }
    }
    rmSync(tempPath, { force: true });
    throw error;
  }
}

export const questionHandlers: Partial<{
  [K in keyof IpcContract]: Handler<K>;
}> = {
  'question:list': (payload) => {
    return listQuestions(getDb(), payload);
  },

  'question:detail': async (payload) => {
    const ctx = getDb();
    // 打开详情时做一次轻量回源校验：只有字段为空/答案越界才修复，正常题不读源库。
    const repair = await repairQuestionIfNeeded(ctx, payload.id);
    const detail = getQuestionDetail(ctx, payload.id);
    if (detail === null) throw new Error(`题目不存在: ${payload.id}`);
    // 之前修过、但这次已经正常的题也要能看到「来自源数据校验/修复」的历史记录。
    const history = repair === null ? latestRepairLogs(ctx, payload.id) : [];
    const repairInfo =
      repair ??
      (history.length > 0
        ? {
            checked: 1,
            issues: 0,
            repaired: history.filter((item) => item.status === 'repaired').length,
            unresolved: history.filter((item) => item.status === 'unresolved').length,
            details: history,
            message: '该题有历史回源校验/修复记录'
          }
        : null);
    return { ...detail, repair: repairInfo };
  },

  'question:save': (payload) => {
    const ctx = getDb();
    const result = saveQuestion(ctx, payload);
    if (result === 'duplicate') {
      throw new Error('题库中已存在相同题干的题目（查重指纹冲突）');
    }
    scheduleUserDataExport(ctx, 1500, { collections: ['questions'] });
    return result;
  },

  'question:delete': (payload) => {
    const ctx = getDb();
    const result = { deleted: deleteQuestions(ctx, payload.ids) };
    scheduleUserDataExport(ctx, 1500, { collections: ['questions', 'notes', 'flags', 'tags'] });
    return result;
  },

  'question:history': (payload) => {
    return getQuestionHistory(getDb(), payload.id);
  },

  'question:export': exportQuestionsToFile,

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
    const ctx = getDb();
    const result = { tag: createTag(ctx, payload.name, payload.category) };
    scheduleUserDataExport(ctx, 1500, { collections: ['tags'] });
    return result;
  },

  'import:parseFile': (payload, event) => parseImportFile(payload, event.sender.id),

  'import:remapCsv': (payload) => {
    // 用户在向导中调整列映射后，按最终映射在主进程侧重新解析（只回传预览）
    const staged = peekStaged(payload.stagingToken);
    if (staged === null || staged.kind !== 'csv') {
      throw new Error('暂存的 CSV 数据不存在或已过期，请重新选择文件');
    }
    const rowsRaw = parseCsv(staged.content, { maxRows: MAX_IMPORT_ROWS + 1 });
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

  'import:execute': async (payload, event) => {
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
    let preFailed: Array<{ index: number; reason: string }>;
    if (staged.kind === 'json') {
      const taken = takeStagedJson(payload.stagingToken);
      dtos = taken?.rows ?? [];
      preFailed = (taken?.parseErrors ?? []).map((item) => ({
        index: item.index,
        reason: `JSON 行解析失败：${item.reason}`
      }));
    } else {
      if (payload.mapping === undefined) {
        throw new Error('CSV 导入需要提供列映射（mapping）');
      }
      const content = takeStagedCsv(payload.stagingToken);
      if (content === null) {
        throw new Error('导入暂存数据不存在或已过期，请重新选择文件');
      }
      const mapped = csvRowsToDtos(
        parseCsv(content, { maxRows: MAX_IMPORT_ROWS + 1 }),
        payload.mapping
      );
      dtos = mapped.rows;
      // CSV 映射/解析失败的行不能静默消失：在创建批次前就并入总量与失败统计，
      // import_batches.total_rows / failed_count 才与源文件一致。
      preFailed = mapped.errors.map((item) => ({
        index: item.index,
        reason: `CSV 行解析失败：${item.reason}`
      }));
    }
    const result = await executeImportAsync(
      ctx,
      dtos,
      payload.strategy,
      sendProgress,
      payload.preserveUserTags !== false,
      { sourceFile: staged.fileName, format: staged.kind },
      preFailed
    );
    scheduleUserDataExport(ctx, 1500, { collections: ['questions', 'tags', 'import-batches'] });
    return result;
  },

  'import:batches': (payload) => {
    return { batches: listImportBatches(getDb(), payload.limit ?? 50) };
  },

  'import:deleteBatch': (payload) => {
    const ctx = getDb();
    const result = { deleted: deleteImportBatch(ctx, payload.batchId, deleteQuestionsService) };
    scheduleUserDataExport(ctx, 1500, { collections: ['questions', 'tags', 'import-batches'] });
    return result;
  }
};
