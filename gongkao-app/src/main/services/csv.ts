/**
 * services/csv.ts — 零依赖 CSV 解析（RFC 4180 子集：支持引号包裹、转义引号、CRLF）。
 * 并提供常见题库 CSV 列名到标准字段的别名映射。
 */
import type { QuestionImportDto, QuestionType, CognitiveLevel } from '@shared/types';
import { QUESTION_TYPES, EXAM_MODULES, COGNITIVE_LEVELS } from '@shared/types';

export const STANDARD_FIELDS = [
  'type',
  'stem',
  'option_a',
  'option_b',
  'option_c',
  'option_d',
  'option_e',
  'option_f',
  'correct_answer',
  'explanation',
  'module',
  'sub_module',
  'difficulty',
  'source',
  'year',
  'cognitive_level',
  'material',
  'group_id',
  'tags'
] as const;
export type StandardField = (typeof STANDARD_FIELDS)[number];

/** 常见别名 -> 标准字段 */
const FIELD_ALIASES: Record<string, StandardField> = {
  题目类型: 'type',
  题型: 'type',
  type: 'type',
  题干: 'stem',
  题目: 'stem',
  question: 'stem',
  stem: 'stem',
  选项a: 'option_a',
  '选项a.': 'option_a',
  选项甲: 'option_a',
  optiona: 'option_a',
  'option_a': 'option_a',
  'a': 'option_a',
  选项b: 'option_b',
  选项乙: 'option_b',
  optionb: 'option_b',
  'option_b': 'option_b',
  'b': 'option_b',
  选项c: 'option_c',
  optionc: 'option_c',
  'option_c': 'option_c',
  'c': 'option_c',
  选项d: 'option_d',
  optiond: 'option_d',
  'option_d': 'option_d',
  'd': 'option_d',
  选项e: 'option_e',
  'option_e': 'option_e',
  选项f: 'option_f',
  'option_f': 'option_f',
  答案: 'correct_answer',
  正确答案: 'correct_answer',
  answer: 'correct_answer',
  correct_answer: 'correct_answer',
  解析: 'explanation',
  答案解析: 'explanation',
  explanation: 'explanation',
  模块: 'module',
  模块分类: 'module',
  module: 'module',
  二级考点: 'sub_module',
  知识点: 'sub_module',
  sub_module: 'sub_module',
  考点: 'sub_module',
  难度: 'difficulty',
  difficulty: 'difficulty',
  来源: 'source',
  年份地区试卷: 'source',
  source: 'source',
  年份: 'year',
  year: 'year',
  认知层级: 'cognitive_level',
  cognitive_level: 'cognitive_level',
  材料: 'material',
  题组材料: 'material',
  material: 'material',
  题组: 'group_id',
  题组id: 'group_id',
  group_id: 'group_id',
  标签: 'tags',
  tags: 'tags'
};

export function suggestMapping(headers: readonly string[]): Record<string, string> {
  const mapping: Record<string, string> = {};
  for (const header of headers) {
    const key = header.trim().toLowerCase().replace(/\s+/g, '');
    const field = FIELD_ALIASES[key];
    if (field !== undefined) {
      mapping[header] = field;
    }
  }
  return mapping;
}

/** 公式注入风险：去掉前导单引号后，首个非空白字符为 = + - @，或首字符为 Tab/CR。 */
function hasCsvFormulaRisk(rest: string): boolean {
  return /^[\t\r]/.test(rest) || /^\s*[=+\-@]/.test(rest);
}

/**
 * 导出端：对可能被 Excel/WPS 当公式执行的单元格前加 '（保留原有前导 ' 并多补一个，保证往返可逆）。
 * S-5：CSV 导出未中和公式前缀 → Excel 打开时公式注入。=1+1 / +cmd / -2+3 / @SUM(...) 加前缀。
 */
export function neutralizeCsvFormula(value: string): string {
  let i = 0;
  while (i < value.length && value[i] === "'") i += 1;
  return hasCsvFormulaRisk(value.slice(i)) ? `'${value}` : value;
}

/** 导入端：撤销 neutralizeCsvFormula 加上的前缀（仅当剩余内容确有公式风险时才剥，普通 ' 开头文本不动）。 */
export function stripCsvFormulaPrefix(value: string): string {
  let i = 0;
  while (i < value.length && value[i] === "'") i += 1;
  return i > 0 && hasCsvFormulaRisk(value.slice(i)) ? value.slice(1) : value;
}

/** CSV 行数超过上限（S-10：解析过程中即中止，不把超大文件全部展开成数组后才发现） */
export class CsvRowLimitError extends Error {
  readonly maxRows: number;

  constructor(maxRows: number) {
    super(`CSV 行数超过上限（${maxRows} 行）`);
    this.name = 'CsvRowLimitError';
    this.maxRows = maxRows;
  }
}

/** 解析单条 CSV 行文本（处理引号内逗号/换行/双引号转义）；可传 maxRows 在超限时立即抛错 */
export function parseCsv(text: string, options?: { maxRows?: number }): string[][] {
  const maxRows = options?.maxRows;
  // 剥离 UTF-8 BOM：Windows 记事本保存的 CSV 首列会被 \uFEFF 污染，导致列映射失配
  const normalized = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let i = 0;
  const pushField = (): void => {
    row.push(field);
    field = '';
  };
  const pushRow = (): void => {
    pushField();
    // 跳过完全空行
    if (!(row.length === 1 && row[0] !== undefined && row[0].trim() === '')) {
      rows.push(row);
      // S-10：超过上限立刻中止解析，避免超大 CSV（如 a\n 重复几千万次）撑爆内存
      if (maxRows !== undefined && rows.length > maxRows) throw new CsvRowLimitError(maxRows);
    }
    row = [];
  };

  while (i < normalized.length) {
    const ch = normalized[i];
    if (inQuotes) {
      if (ch === '"') {
        const next = normalized[i + 1];
        if (next === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      // 只有字段开头的引号才开启引用模式；题干中间的引号（如「所谓“好”」）按普通字符处理，
      // 否则会吞掉后续分隔符，整行错列。
      if (field.trim() === '') {
        field = '';
        inQuotes = true;
      } else {
        field += ch;
      }
      i += 1;
      continue;
    }
    if (ch === ',') {
      pushField();
      i += 1;
      continue;
    }
    if (ch === '\r') {
      if (normalized[i + 1] === '\n') i += 1;
      pushRow();
      i += 1;
      continue;
    }
    if (ch === '\n') {
      pushRow();
      i += 1;
      continue;
    }
    field += ch;
    i += 1;
  }
  if (inQuotes) {
    // 未闭合引号会把文件剩余内容全部吞成一条记录（后续行静默丢失），必须报错。
    throw new Error(
      `CSV 存在未闭合的引号（第 ${rows.length + 1} 行附近）。请检查该行引号是否成对，或改用 JSON 导入。`
    );
  }
  if (field.length > 0 || row.length > 0) pushRow();
  return rows;
}

function parseType(raw: string): QuestionType | null {
  const v = raw.trim().toLowerCase();
  const map: Record<string, QuestionType> = {
    单选: 'single_choice',
    单选题: 'single_choice',
    single: 'single_choice',
    single_choice: 'single_choice',
    多选: 'multiple_choice',
    多选题: 'multiple_choice',
    multiple: 'multiple_choice',
    multiple_choice: 'multiple_choice',
    判断: 'true_false',
    判断题: 'true_false',
    true_false: 'true_false',
    填空: 'fill_blank',
    填空题: 'fill_blank',
    fill_blank: 'fill_blank',
    主观: 'subjective',
    主观题: 'subjective',
    subjective: 'subjective',
    申论: 'essay',
    申论题: 'essay',
    essay: 'essay'
  };
  return map[v] ?? null;
}

function parseModule(raw: string): ExamModuleOrThrow | null {
  const v = raw.trim();
  const direct = (EXAM_MODULES as readonly string[]).includes(v) ? (v as ExamModuleOrThrow) : null;
  if (direct !== null) return direct;
  const labelMap: Record<string, string> = {
    言语理解: 'verbal',
    数量关系: 'quantitative',
    判断推理: 'judgment',
    资料分析: 'data_analysis',
    常识判断: 'common_knowledge',
    政治理论: 'political_theory'
  };
  const mapped = labelMap[v];
  if (mapped !== undefined && (EXAM_MODULES as readonly string[]).includes(mapped)) {
    return mapped as ExamModuleOrThrow;
  }
  return null;
}
type ExamModuleOrThrow = (typeof EXAM_MODULES)[number];

function parseCognitive(raw: string): CognitiveLevel | null {
  const v = raw.trim();
  const labelMap: Record<string, string> = {
    识记: 'remember',
    理解: 'understand',
    应用: 'apply',
    分析: 'analyze'
  };
  const candidate = (COGNITIVE_LEVELS as readonly string[]).includes(v)
    ? v
    : (labelMap[v] ?? null);
  if (candidate !== null && (COGNITIVE_LEVELS as readonly string[]).includes(candidate)) {
    return candidate as CognitiveLevel;
  }
  return null;
}

export interface CsvToDtoResult {
  rows: QuestionImportDto[];
  errors: { index: number; reason: string }[];
}

/**
 * 将 CSV 行（已按 mapping 映射为标准字段）转换为导入 DTO。
 * mapping: CSV 列名 -> StandardField
 */
export function csvRowsToDtos(
  rows: readonly string[][],
  mapping: Readonly<Record<string, string>>
): CsvToDtoResult {
  const result: CsvToDtoResult = { rows: [], errors: [] };
  if (rows.length === 0) return result;
  const headers = rows[0];
  if (headers === undefined) return result;

  for (let i = 1; i < rows.length; i += 1) {
    const row = rows[i];
    if (row === undefined) continue;
    // 列数严格校验：多出的单元格通常意味着某行有未转义逗号，继续按下标映射会把
    // 后续列整体错位（答案列读到解析列），必须让用户看到具体行。
    if (row.length > headers.length) {
      result.errors.push({
        index: i - 1,
        reason: `列数 ${row.length} 多于表头 ${headers.length}（检查该行是否有未转义的逗号或引号）`
      });
      continue;
    }
    const record: Record<string, string> = {};
    for (let c = 0; c < headers.length; c += 1) {
      const header = headers[c];
      const cell = row[c] ?? '';
      if (header === undefined) continue;
      const field = mapping[header];
      if (field === undefined) continue;
      // S-5：撤销导出端为防 Excel 公式注入加上的前导 '，保证「导出 → 导入」往返一致。
      record[field] = stripCsvFormulaPrefix(cell);
    }
    try {
      const dto = recordToDto(record);
      result.rows.push(dto);
    } catch (error) {
      result.errors.push({
        index: i - 1,
        reason: error instanceof Error ? error.message : String(error)
      });
    }
  }
  return result;
}

/** 将一条标准字段记录转换为 DTO；缺失必填字段时抛错 */
export function recordToDto(record: Readonly<Record<string, string>>): QuestionImportDto {
  const stem = (record['stem'] ?? '').trim();
  if (stem.length === 0) throw new Error('题干为空');

  const typeRaw = parseType(record['type'] ?? '');
  if (typeRaw === null) throw new Error(`无法识别题型: ${record['type'] ?? '(空)'}`);

  const moduleRaw = parseModule(record['module'] ?? '');
  if (moduleRaw === null) throw new Error(`无法识别模块: ${record['module'] ?? '(空)'}`);

  const answerRaw = (record['correct_answer'] ?? '').trim();
  if (answerRaw.length === 0) throw new Error('正确答案为空');

  const options: Record<string, string> = {};
  const optionLetters = ['a', 'b', 'c', 'd', 'e', 'f'] as const;
  for (const letter of optionLetters) {
    const content = record[`option_${letter}`];
    if (content !== undefined && content.trim().length > 0) {
      options[letter.toUpperCase()] = content.trim();
    }
  }

  const isChoice = typeRaw === 'single_choice' || typeRaw === 'multiple_choice';
  if (isChoice && Object.keys(options).length < 2) {
    throw new Error('选择题至少需要 2 个选项');
  }

  let correctAnswer: string | string[];
  if (isChoice) {
    const letters = answerRaw
      .toUpperCase()
      .split(/[\s、,，/+|]+/)
      .map((s) => s.trim())
      .filter((s) => /^[A-H]$/.test(s));
    if (letters.length === 0) throw new Error(`无法从答案中识别选项字母: ${answerRaw}`);
    correctAnswer = typeRaw === 'single_choice' ? letters[0] ?? 'A' : letters.sort();
  } else {
    correctAnswer = answerRaw;
  }

  const difficultyRaw = record['difficulty'];
  let difficulty: number | undefined;
  if (difficultyRaw !== undefined && difficultyRaw.trim().length > 0) {
    const d = Number.parseInt(difficultyRaw, 10);
    if (Number.isFinite(d) && d >= 1 && d <= 5) difficulty = d;
  }

  const yearRaw = record['year'];
  let year: number | null = null;
  if (yearRaw !== undefined && yearRaw.trim().length > 0) {
    const y = Number.parseInt(yearRaw, 10);
    if (Number.isFinite(y)) year = y;
  }

  const tags = (record['tags'] ?? '')
    .split(/[;；|、]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const dto: QuestionImportDto = {
    type: typeRaw,
    stem,
    options: isChoice ? options : undefined,
    correctAnswer,
    explanation: record['explanation'] ?? '',
    module: moduleRaw,
    subModule: record['sub_module'] ?? '',
    difficulty,
    source: record['source'] ?? '',
    year,
    cognitiveLevel: parseCognitive(record['cognitive_level'] ?? '') ?? undefined,
    material: record['material'],
    groupId: record['group_id'],
    // 导出 CSV 新增的溯源列：保留后重新导入才能命中内容包/源题库的原指纹
    externalId:
      record['externalId'] !== undefined && record['externalId'].trim() !== ''
        ? record['externalId'].trim()
        : record['external_id']?.trim() || undefined,
    region: record['region']?.trim() || undefined,
    fingerprintKey:
      record['fingerprintKey']?.trim() ||
      (record['externalId'] !== undefined && record['externalId'].trim() !== ''
        ? record['externalId'].trim()
        : record['external_id']?.trim() || undefined),
    dedupeKey:
      record['dedupeKey']?.trim() ||
      record['fingerprint']?.trim() ||
      undefined,
    tags: tags.length > 0 ? tags : undefined
  };
  return dto;
}

/** 溯源 id 归一化：内容包/导出文件里可能是数字或字符串，必须统一成字符串。 */
function normalizeExternalId(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? undefined : trimmed;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

/** JSON 导入校验：结构合法返回 DTO，否则抛错（错误信息含下标） */
export function jsonValueToDto(value: unknown, index: number): QuestionImportDto {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`第 ${index} 条不是对象`);
  }
  const record = value as Record<string, unknown>;
  const stem = record['stem'];
  if (typeof stem !== 'string' || stem.trim().length === 0) {
    throw new Error(`第 ${index} 条题干为空`);
  }
  const type = record['type'];
  if (typeof type !== 'string' || !(QUESTION_TYPES as readonly string[]).includes(type)) {
    throw new Error(`第 ${index} 条题型不合法: ${String(type)}`);
  }
  const module = record['module'];
  if (typeof module !== 'string' || !(EXAM_MODULES as readonly string[]).includes(module)) {
    throw new Error(`第 ${index} 条模块不合法: ${String(module)}`);
  }
  const rawAnswer = record['correctAnswer'];
  let correctAnswer: string | string[];
  if (typeof rawAnswer === 'string') {
    correctAnswer = rawAnswer;
  } else if (
    Array.isArray(rawAnswer) &&
    rawAnswer.every((s) => typeof s === 'string')
  ) {
    correctAnswer = rawAnswer as string[];
  } else {
    throw new Error(`第 ${index} 条正确答案不合法`);
  }

  const rawOptions = record['options'];
  let options: Record<string, string> | undefined;
  if (typeof rawOptions === 'object' && rawOptions !== null && !Array.isArray(rawOptions)) {
    options = {};
    for (const [k, v] of Object.entries(rawOptions)) {
      if (typeof v === 'string') options[k] = v;
    }
  }

  // 选择题必须有至少两个选项，且答案字母必须落在选项范围内；否则导入后在练习页无法作答。
  if (type === 'single_choice' || type === 'multiple_choice') {
    if (options === undefined || Object.keys(options).length < 2) {
      throw new Error(`第 ${index} 条选择题至少需要 2 个选项`);
    }
    const answers = Array.isArray(correctAnswer) ? correctAnswer : [correctAnswer];
    if (answers.length === 0) throw new Error(`第 ${index} 条选择题答案为空`);
    if (type === 'single_choice' && answers.length !== 1) {
      throw new Error(`第 ${index} 条单选题只能有一个正确答案`);
    }
    const letters = new Set(Object.keys(options).map((letter) => letter.toUpperCase()));
    for (const answer of answers) {
      if (!letters.has(answer.toUpperCase())) {
        throw new Error(`第 ${index} 条答案 ${answer} 不在选项范围内`);
      }
    }
  }

  const rawTags = record['tags'];
  const tags = Array.isArray(rawTags)
    ? rawTags.filter((s): s is string => typeof s === 'string')
    : undefined;

  const difficulty = record['difficulty'];
  const year = record['year'];
  const cognitive = record['cognitiveLevel'];
  const externalId = normalizeExternalId(record['externalId']);
  const dto: QuestionImportDto = {
    type: type as QuestionType,
    stem,
    options,
    correctAnswer,
    explanation:
      typeof record['explanation'] === 'string' ? record['explanation'] : '',
    module: module as (typeof EXAM_MODULES)[number],
    subModule: typeof record['subModule'] === 'string' ? record['subModule'] : '',
    difficulty:
      typeof difficulty === 'number' && difficulty >= 1 && difficulty <= 5
        ? difficulty
        : undefined,
    source: typeof record['source'] === 'string' ? record['source'] : '',
    year: typeof year === 'number' ? year : null,
    cognitiveLevel:
      typeof cognitive === 'string' && (COGNITIVE_LEVELS as readonly string[]).includes(cognitive)
        ? (cognitive as CognitiveLevel)
        : undefined,
    material: typeof record['material'] === 'string' ? record['material'] : undefined,
    groupId: typeof record['groupId'] === 'string' ? record['groupId'] : undefined,
    tags,
    externalId,
    // 地区是专题筛选与回源定位的一部分；JSON 导出/导入必须保留
    region: typeof record['region'] === 'string' ? record['region'] : undefined,
    paperKey: typeof record['paperKey'] === 'string' ? record['paperKey'] : undefined,
    // 数字 id 也必须生成稳定指纹键：否则同题干不同 id 会被静默合并成一道题。
    fingerprintKey: normalizeExternalId(record['fingerprintKey']) ?? externalId,
    dedupeKey:
      normalizeExternalId(record['dedupeKey']) ?? normalizeExternalId(record['fingerprint']),
    hasImages: typeof record['hasImages'] === 'boolean' ? record['hasImages'] : undefined,
    imageCount: typeof record['imageCount'] === 'number' ? record['imageCount'] : undefined
  };
  return dto;
}
