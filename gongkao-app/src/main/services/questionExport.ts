/**
 * services/questionExport.ts — 题库导出（JSON / CSV）。
 *
 * 设计目标：导出的 JSON 必须能被导入向导（import:parseFile）原样重新导入。
 * - JSON：字段名与 shared/types 的 QuestionImportDto 完全一致；选择题答案输出字母数组，
 *   其他题型保留原答案（通常为字符串）。material / groupId 显式输出 null（导入端把 null 视为缺省）。
 * - CSV：表头固定 22 列，选项展开到 optionA..optionF；含逗号/引号/换行的字段按 RFC 4180 转义；
 *   BOM + CRLF（Windows 记事本友好）。
 *
 * 关于「超过 6 个选项」：导入端 src/main/services/csv.ts 的 recordToDto 只读取 option_a..option_f，
 * 没有任何额外 options 列可承载第 7 个及以后的选项；把完整 options JSON 塞进 optionA 会被当成
 * 选项文本，重新导入后数据必然损坏。因此 CSV 遇到 >6 个选项的题会抛出明确错误并提示改用 JSON，
 * 而不是静默丢失选项。JSON 导出不受此限制。
 *
 * 本模块的序列化部分为纯函数（不读文件），便于单测；查询部分只依赖 DbContext。
 */
import type {
  CognitiveLevel,
  ExamModule,
  QuestionImportDto,
  QuestionOptions,
  QuestionType
} from '@shared/types';
import type { DbContext } from '@main/db/client';
import type { ListQuestionsReq } from '@main/ipc/contract';
import { queryAll, queryOne } from '@main/db/sql';
import { neutralizeCsvFormula, suggestMapping } from './csv';
import { buildListFilters } from './questionService';

/** 单次导出的题目上限（防止一次 IPC / 一次文件写入长时间阻塞主进程） */
export const MAX_EXPORT_QUESTIONS = 50_000;

/** UTF-8 BOM：Windows 记事本识别 UTF-8 所需的文件头（不要用可见字符） */
const UTF8_BOM = String.fromCharCode(0xfeff);

/**
 * 导出 DTO：结构与 QuestionImportDto 一致，仅把 material / groupId 明确为 null（缺省题库字段），
 * tags 保证为数组。运行时可直接交给 import:parseFile 的 jsonValueToDto。
 */
export type QuestionExportDto = Omit<
  QuestionImportDto,
  'material' | 'groupId' | 'tags' | 'explanation' | 'subModule' | 'difficulty' | 'source' | 'year'
> & {
  explanation: string;
  subModule: string;
  difficulty: number;
  source: string;
  year: number | null;
  material: string | null;
  groupId: string | null;
  tags: string[];
};

/** 导出查询使用的题目行（已解析 JSON 列） */
export interface ExportQuestionRow {
  id: string;
  type: QuestionType;
  stem: string;
  options: QuestionOptions | null;
  correctAnswer: string | string[];
  explanation: string;
  module: ExamModule;
  subModule: string;
  difficulty: number;
  source: string;
  year: number | null;
  cognitiveLevel: CognitiveLevel | null;
  material: string | null;
  groupId: string | null;
  externalId: string | null;
  region: string;
  /** 库内稳定去重身份（keep 副本没有 externalId 时唯一可恢复的标识） */
  fingerprint: string;
}

/** CSV 固定表头（与导入端别名兼容；optionA..F 可被 suggestMapping 识别） */
export const EXPORT_CSV_HEADERS = [
  'type',
  'stem',
  'optionA',
  'optionB',
  'optionC',
  'optionD',
  'optionE',
  'optionF',
  'correctAnswer',
  'explanation',
  'module',
  'subModule',
  'difficulty',
  'source',
  'year',
  'cognitiveLevel',
  'material',
  'groupId',
  'externalId',
  'region',
  'dedupeKey',
  'tags'
] as const;

/**
 * 导入端 suggestMapping 只收录了 optionA..F 的 camelCase 别名，
 * 未收录 correctAnswer / subModule / cognitiveLevel / groupId。
 * 导出 CSV 使用这 4 个 camelCase 表头，这里补齐映射，保证「导出 -> 导入」开箱即用。
 */
export function suggestExportCsvMapping(headers: readonly string[]): Record<string, string> {
  const mapping = suggestMapping(headers);
  const exportAliases: ReadonlyArray<[string, string]> = [
    ['correctAnswer', 'correct_answer'],
    ['subModule', 'sub_module'],
    ['cognitiveLevel', 'cognitive_level'],
    ['groupId', 'group_id'],
    ['externalId', 'externalId'],
    ['external_id', 'externalId'],
    ['region', 'region'],
    ['dedupeKey', 'dedupeKey'],
    ['fingerprint', 'dedupeKey']
  ];
  for (const [header, field] of exportAliases) {
    if (headers.includes(header)) mapping[header] = field;
  }
  return mapping;
}

/* ============================== 查询（真实 SQLite） ============================== */

interface ExportDbRow {
  id: string;
  type: QuestionType;
  stem: string;
  options: string | null;
  correctAnswer: string;
  explanation: string;
  module: ExamModule;
  subModule: string;
  difficulty: number;
  source: string;
  year: number | null;
  cognitiveLevel: CognitiveLevel | null;
  material: string | null;
  groupId: string | null;
  externalId: string | null;
  region: string;
  /** 库内稳定去重身份（keep 副本没有 externalId 时唯一可恢复的标识） */
  fingerprint: string;
}

function parseOptions(raw: string | null): QuestionOptions | null {
  if (raw === null || raw.trim() === '') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const options: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string') options[key] = value;
    }
    return options;
  } catch {
    return null;
  }
}

function parseCorrectAnswer(raw: string): string | string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'string') return parsed;
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) {
      return parsed as string[];
    }
  } catch {
    // 老数据/脏数据可能不是 JSON 文本：按原样作为字符串返回
  }
  return raw;
}

/**
 * 查询待导出的题目（含标签）。
 * @param filters 传入即按 question:list 同一套 buildListFilters 筛选（scope=filtered）；不传导出全库。
 */
export function listQuestionsForExport(
  ctx: DbContext,
  filters?: ListQuestionsReq['filters'] | undefined
): QuestionExportDto[] {
  const { whereSql, params } =
    filters !== undefined ? buildListFilters(filters) : { whereSql: '', params: [] };

  const countRow = queryOne<{ c: number }>(
    ctx.raw,
    `SELECT COUNT(*) AS c FROM questions q ${whereSql}`,
    params
  );
  const total = countRow?.c ?? 0;
  if (total > MAX_EXPORT_QUESTIONS) {
    throw new Error(
      `本次导出共 ${total} 题，超过单次上限 ${MAX_EXPORT_QUESTIONS} 题，请缩小筛选范围后再导出`
    );
  }

  const rows = queryAll<ExportDbRow>(
    ctx.raw,
    `SELECT q.id, q.type, q.stem, q.options, q.correct_answer AS correctAnswer,
            q.explanation, q.module, q.sub_module AS subModule, q.difficulty, q.source,
            q.year, q.cognitive_level AS cognitiveLevel, q.material, q.group_id AS groupId,
            q.external_id AS externalId, q.region, q.fingerprint
     FROM questions q
     ${whereSql}
     ORDER BY q.created_at ASC, q.id ASC
     LIMIT ?`,
    [...params, MAX_EXPORT_QUESTIONS]
  );

  const tagRows = queryAll<{ questionId: string; name: string }>(
    ctx.raw,
    `SELECT qt.question_id AS questionId, t.name AS name
     FROM question_tags qt
     JOIN tags t ON t.id = qt.tag_id
     WHERE qt.question_id IN (SELECT q.id FROM questions q ${whereSql})
     ORDER BY qt.question_id ASC, t.name ASC`,
    params
  );
  const tagsByQuestion = new Map<string, string[]>();
  for (const tagRow of tagRows) {
    const list = tagsByQuestion.get(tagRow.questionId);
    if (list !== undefined) {
      list.push(tagRow.name);
    } else {
      tagsByQuestion.set(tagRow.questionId, [tagRow.name]);
    }
  }

  return questionsToExportDtos(
    rows.map((row) => ({
      id: row.id,
      type: row.type,
      stem: row.stem,
      options: parseOptions(row.options),
      correctAnswer: parseCorrectAnswer(row.correctAnswer),
      explanation: row.explanation,
      module: row.module,
      subModule: row.subModule,
      difficulty: row.difficulty,
      source: row.source,
      year: row.year,
      cognitiveLevel: row.cognitiveLevel,
      material: row.material,
      groupId: row.groupId,
      externalId: row.externalId,
      region: row.region,
      fingerprint: row.fingerprint
    })),
    tagsByQuestion
  );
}

/* ============================== 纯函数：行 -> 导入 DTO ============================== */

function isChoiceType(type: QuestionType): boolean {
  return type === 'single_choice' || type === 'multiple_choice';
}

/**
 * 把库中的选择题答案统一成字母数组（导出规范要求数组）。
 * 兼容历史数据：字符串 "A"、逗号分隔 "A,C"、紧凑写法 "AC"。
 */
function choiceAnswerArray(raw: string | string[]): string[] {
  const tokens = Array.isArray(raw) ? raw : raw.split(/[\s、,，/+|]+/);
  const letters: string[] = [];
  for (const token of tokens) {
    const upper = token.trim().toUpperCase();
    if (/^[A-Z]$/.test(upper)) {
      letters.push(upper);
    } else if (/^[A-Z]{2,}$/.test(upper)) {
      letters.push(...upper.split(''));
    }
  }
  if (letters.length === 0) {
    // 脏数据兜底：保留原始文本，至少不丢答案
    return Array.isArray(raw) ? raw.filter((item) => item.trim().length > 0) : [raw];
  }
  return [...new Set(letters)].sort();
}

/** 把查询行转换为可被导入端直接消费的 DTO（纯函数，不读文件/数据库） */
export function questionsToExportDtos(
  rows: readonly ExportQuestionRow[],
  tagsByQuestion: ReadonlyMap<string, readonly string[]>
): QuestionExportDto[] {
  return rows.map((row) => rowToExportDto(row, tagsByQuestion.get(row.id) ?? []));
}

function rowToExportDto(
  row: ExportQuestionRow,
  tags: readonly string[]
): QuestionExportDto {
  const choice = isChoiceType(row.type);
  return {
    type: row.type,
    stem: row.stem,
    options: choice && row.options !== null ? { ...row.options } : undefined,
    correctAnswer: choice ? choiceAnswerArray(row.correctAnswer) : row.correctAnswer,
    explanation: row.explanation,
    module: row.module,
    subModule: row.subModule,
    difficulty: row.difficulty,
    source: row.source,
    year: row.year,
    cognitiveLevel: row.cognitiveLevel ?? undefined,
    material: row.material,
    groupId: row.groupId,
    // 保留溯源：内容包/源题库题目的指纹依赖 externalId（fingerprintKey），
    // 丢失后重新导入会按普通指纹插入，产生整批同题干重复题。
    externalId: row.externalId ?? undefined,
    fingerprintKey: row.externalId ?? undefined,
    // keep 副本没有 externalId，但库内 fingerprint 是稳定的去重身份；
    // 导出后重新导入必须命中同一条记录，否则每轮导出/导入都会多一批副本。
    dedupeKey: row.fingerprint,
    region: row.region,
    tags: [...tags]
  };
}

/* ============================== 流式导出（内存有界） ============================== */

/**
 * 计算待导出题量（只做 COUNT，不读取题目内容）。
 * 保存对话框必须先用它拿到 count：用户取消时不能为了返回 count 把整库图片题读进内存。
 */
export function countQuestionsForExport(
  ctx: DbContext,
  filters?: ListQuestionsReq['filters'] | undefined
): number {
  const { whereSql, params } =
    filters !== undefined ? buildListFilters(filters) : { whereSql: '', params: [] };
  const countRow = queryOne<{ c: number }>(
    ctx.raw,
    `SELECT COUNT(*) AS c FROM questions q ${whereSql}`,
    params
  );
  const total = countRow?.c ?? 0;
  if (total > MAX_EXPORT_QUESTIONS) {
    throw new Error(
      `本次导出共 ${total} 题，超过单次上限 ${MAX_EXPORT_QUESTIONS} 题，请缩小筛选范围后再导出`
    );
  }
  return total;
}

/**
 * 逐题产出导出 DTO，内存只保留当前一题。
 *
 * 题库含大量 base64 图片（整库可达 700MB+），旧实现 listQuestionsForExport 会把
 * 全部题干/材料/解析同时装进内存再由 JSON.stringify 再复制一份，9,000 题就会
 * 超过 Electron 主进程 2GB 堆上限（实测 OOM 崩溃）。这里用 SQLite iterate +
 * 单题查标签，峰值内存由「最大的一道题」决定，而不是整库。
 */
export function forEachQuestionForExport(
  ctx: DbContext,
  filters: ListQuestionsReq['filters'] | undefined,
  onDto: (dto: QuestionExportDto) => void
): number {
  const total = countQuestionsForExport(ctx, filters);
  if (total === 0) return 0;

  const { whereSql, params } =
    filters !== undefined ? buildListFilters(filters) : { whereSql: '', params: [] };
  const questionStmt = ctx.raw.prepare(
    `SELECT q.id, q.type, q.stem, q.options, q.correct_answer AS correctAnswer,
            q.explanation, q.module, q.sub_module AS subModule, q.difficulty, q.source,
            q.year, q.cognitive_level AS cognitiveLevel, q.material, q.group_id AS groupId,
            q.external_id AS externalId, q.region, q.fingerprint
     FROM questions q
     ${whereSql}
     ORDER BY q.created_at ASC, q.id ASC
     LIMIT ?`
  );
  // question_tags 主键 (question_id, tag_id)，按题查标签是索引命中；比一次把
  // 全库标签读进 Map 更省内存，也避免 9,000 题再复制一份字符串键。
  const tagStmt = ctx.raw.prepare(
    `SELECT t.name AS name
     FROM question_tags qt
     JOIN tags t ON t.id = qt.tag_id
     WHERE qt.question_id = ?
     ORDER BY t.name ASC`
  );

  let written = 0;
  for (const raw of questionStmt.iterate(...params, MAX_EXPORT_QUESTIONS)) {
    const row = raw as ExportDbRow;
    const tagRows = tagStmt.all(row.id) as Array<{ name: string }>;
    onDto(
      rowToExportDto(
        {
          id: row.id,
          type: row.type,
          stem: row.stem,
          options: parseOptions(row.options),
          correctAnswer: parseCorrectAnswer(row.correctAnswer),
          explanation: row.explanation,
          module: row.module,
          subModule: row.subModule,
          difficulty: row.difficulty,
          source: row.source,
          year: row.year,
          cognitiveLevel: row.cognitiveLevel,
          material: row.material,
          groupId: row.groupId,
          externalId: row.externalId,
          region: row.region,
          fingerprint: row.fingerprint
        },
        tagRows.map((tag) => tag.name)
      )
    );
    written += 1;
  }
  return written;
}

/**
 * 流式生成与 buildExportJson 等价（BOM + 缩进数组）的 JSON 文本，每道题回调一次。
 * 文本格式与 JSON.stringify(dtos, null, 2) 一致，导入端无需任何改动。
 */
export function streamExportJson(
  ctx: DbContext,
  filters: ListQuestionsReq['filters'] | undefined,
  write: (chunk: string) => void
): number {
  write(`${UTF8_BOM}[\n`);
  let first = true;
  const written = forEachQuestionForExport(ctx, filters, (dto) => {
    const body = JSON.stringify(dto, null, 2)
      .split('\n')
      .map((line) => `  ${line}`)
      .join('\n');
    write(`${first ? '' : ',\n'}${body}`);
    first = false;
  });
  write(first ? ']\n' : '\n]\n');
  return written;
}

/** 流式生成与 buildExportCsv 等价（BOM + CRLF + 固定表头）的 CSV 文本，每道题回调一次。 */
export function streamExportCsv(
  ctx: DbContext,
  filters: ListQuestionsReq['filters'] | undefined,
  write: (chunk: string) => void
): number {
  write(`${UTF8_BOM}${EXPORT_CSV_HEADERS.join(',')}\r\n`);
  return forEachQuestionForExport(ctx, filters, (dto) => {
    write(`${csvValues(dto).map(csvEscape).join(',')}\r\n`);
  });
}

/* ============================== 纯函数：JSON ============================== */

/** 生成带 UTF-8 BOM 的 JSON 文本（导入端会剥离 BOM） */
export function buildExportJson(dtos: readonly QuestionExportDto[]): string {
  return `\uFEFF${JSON.stringify(dtos, null, 2)}\n`;
}

/* ============================== 纯函数：CSV ============================== */

const CSV_MAX_OPTION_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'] as const;

function csvEscape(value: string): string {
  // S-5：以 = + - @ / Tab / CR 开头的单元格会被 Excel/WPS 当公式执行 —— 先加 ' 中和，再按 RFC 4180 转义。
  const guarded = neutralizeCsvFormula(value);
  if (guarded !== value || /[",\r\n]/.test(guarded)) {
    return `"${guarded.replace(/"/g, '""')}"`;
  }
  return guarded;
}

const TRUE_VALUES = new Set(['对', '正确', 'true', 't', '√', '是', 'y', 'yes']);
const FALSE_VALUES = new Set(['错', '错误', 'false', 'f', '×', '否', 'n', 'no']);

/**
 * CSV 的 correctAnswer 列：
 * - 选择题：字母串（多选用逗号分隔，如 "A,C"；导入端按 [\\s、,，/+|] 拆分，可正确还原）
 * - 判断题：归一为 对/错（字母答案原样保留，导入端不解析判断题答案）
 * - 其他：原文。数组答案（多空填空）CSV 无法表达，抛错提示改用 JSON。
 */
function csvCorrectAnswer(dto: QuestionExportDto): string {
  if (isChoiceType(dto.type)) {
    return choiceAnswerArray(dto.correctAnswer).join(',');
  }
  if (Array.isArray(dto.correctAnswer)) {
    if (dto.type === 'true_false') {
      const first = dto.correctAnswer[0] ?? '';
      return csvTrueFalseAnswer(first);
    }
    throw new Error('CSV 无法表示数组形式的非选择题答案（如多空填空），请改用 JSON 导出');
  }
  return dto.type === 'true_false' ? csvTrueFalseAnswer(dto.correctAnswer) : dto.correctAnswer;
}

function csvTrueFalseAnswer(raw: string): string {
  const normalized = raw.trim().toLowerCase();
  if (TRUE_VALUES.has(normalized)) return '对';
  if (FALSE_VALUES.has(normalized)) return '错';
  return raw;
}

/** 选项按字母归一并校验 CSV 可表达性（仅 A-F） */
function csvOptionColumns(dto: QuestionExportDto): Record<string, string> {
  if (!isChoiceType(dto.type) || dto.options === undefined) {
    return {};
  }
  const normalized = new Map<string, string>();
  for (const [key, value] of Object.entries(dto.options)) {
    // 空选项在 CSV 导入端会被忽略，导出时同样不占用 A-F 名额
    if (value.trim() === '') continue;
    normalized.set(key.trim().toUpperCase(), value);
  }
  const unsupported = [...normalized.keys()].filter(
    (letter) => !(CSV_MAX_OPTION_LETTERS as readonly string[]).includes(letter)
  );
  if (unsupported.length > 0) {
    throw new Error(
      `CSV 最多支持 A-F 六个选项，题目「${dto.stem.slice(0, 30)}」含 ${
        normalized.size
      } 个选项（${unsupported.join('、')} 超出范围），请改用 JSON 导出`
    );
  }
  return Object.fromEntries(normalized);
}

function csvValues(dto: QuestionExportDto): string[] {
  const options = csvOptionColumns(dto);
  return [
    dto.type,
    dto.stem,
    options['A'] ?? '',
    options['B'] ?? '',
    options['C'] ?? '',
    options['D'] ?? '',
    options['E'] ?? '',
    options['F'] ?? '',
    csvCorrectAnswer(dto),
    dto.explanation,
    dto.module,
    dto.subModule,
    String(dto.difficulty),
    dto.source,
    dto.year === null ? '' : String(dto.year),
    dto.cognitiveLevel ?? '',
    dto.material ?? '',
    dto.groupId ?? '',
    dto.externalId ?? '',
    dto.region ?? '',
    dto.dedupeKey ?? '',
    dto.tags.join('、')
  ];
}

/** 生成带 UTF-8 BOM、CRLF 行尾的 CSV 文本 */
export function buildExportCsv(dtos: readonly QuestionExportDto[]): string {
  const lines = [EXPORT_CSV_HEADERS.join(',')];
  for (const dto of dtos) {
    lines.push(csvValues(dto).map(csvEscape).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}
