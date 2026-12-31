/**
 * shared/text.ts — 文本处理纯函数（主/渲染进程共享，可单元测试）。
 */

/** 中文标点 -> 半角映射（用于指纹归一化） */
const FULL_TO_HALF: Record<string, string> = {
  '，': ',',
  '。': '.',
  '：': ':',
  '；': ';',
  '？': '?',
  '！': '!',
  '（': '(',
  '）': ')',
  '“': '"',
  '”': '"',
  '‘': "'",
  '’': "'",
  '、': ',',
  '《': '<',
  '》': '>',
  '　': ' ',
  '－': '-',
  '～': '~'
};

/** 去除题干首部的题号前缀，如 “1.” “12、” “（3）” “(3)” “第1题：” “一、” “十二．” */
const QUESTION_NUMBER_PREFIX =
  /^\s*(?:[（(]\s*\d{1,3}\s*[)）][.、．:：]?|[（(]?\d{1,3}[)）][.、．:：]?|\d{1,3}[.、．:：](?!\d)\s*|第\s*\d{1,3}\s*题[.、．:：\s]?|[一二三四五六七八九十]{1,3}[、.．]\s*)/;

/** 统一全角标点为半角 */
export function normalizePunctuation(text: string): string {
  let out = '';
  for (const ch of text) {
    out += FULL_TO_HALF[ch] ?? ch;
  }
  return out;
}

/**
 * 归一化题干（用于查重指纹）：
 * 1. trim
 * 2. 去除首部题号前缀（“1.” “（1）” “第1题” “一、” 等）
 * 3. 再次 trim（题号后可能残留空白）
 * 4. 连续空白压缩为单个空格
 * 5. 空格紧邻标点/符号时删除（“( ):” 与 “():” 应视为相同）
 * 6. 全角标点统一为半角
 */
export function normalizeStem(rawStem: string): string {
  const trimmed = rawStem.trim().replace(QUESTION_NUMBER_PREFIX, '').trim();
  const collapsed = trimmed.replace(/\s+/g, ' ');
  const tight = collapsed.replace(/ (?=[\p{P}\p{S}])|(?<=[\p{P}\p{S}]) /gu, '');
  return normalizePunctuation(tight);
}

/**
 * 字数统计（申论作答，提示词 8 规则）：
 * 汉字、标点、字母、数字各计 1，连续空白计 1。
 */
export function countEssayWords(text: string): number {
  if (text.length === 0) return 0;
  // 空白连续段替换为单个占位符，再逐字符计数
  const collapsed = text.replace(/\s+/g, '\u0001');
  let count = 0;
  for (const ch of collapsed) {
    if (ch === '\u0001') {
      count += 1;
      continue;
    }
    if (/[\u4e00-\u9fff\u3400-\u4dbf]/.test(ch)) {
      count += 1;
      continue;
    }
    if (/[A-Za-z0-9]/.test(ch)) {
      count += 1;
      continue;
    }
    // 其余视为标点符号（含中英文标点）
    if (/\p{P}|\p{S}/u.test(ch)) {
      count += 1;
    }
  }
  return count;
}

/** 截断字符串到指定长度并追加省略号 */
export function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen)}…`;
}

/**
 * 题干预览：保留文字，把内嵌图片（data URI 的 Markdown 图片 / 原始 <img>）替换为 [图片]。
 * 列表、试卷详情表格等纯文本位置必须走这里，否则会把整段 base64 当正文展示。
 */
const DATA_IMAGE_MARKDOWN_RE = /!\[[^\]]*\]\(data:image\/[^)]*\)/g;

/**
 * F-10：写人类可读派生 JSON（桌面 gongkao-xiaojiu 下的 行测/申论/错题/收藏/笔记/练习历史）前，
 * 把内嵌 base64 图片替换为 [图片]（与 summarizeStem 同占位符）。
 * 数据库与 user-data 真源保持原样 —— 真源逐题快照是离线无损重建题目（含图，B20）的唯一依据。
 */
const RAW_DATA_IMAGE_RE = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi;

export function stripDataImages(text: string): string {
  if (text === '' || !/data:image\//i.test(text)) return text;
  return text
    .replace(DATA_IMAGE_MARKDOWN_RE, '[图片]')
    .replace(/<img\b[^>]*\bdata:image[^>]*>/gi, '[图片]')
    .replace(RAW_DATA_IMAGE_RE, '[图片]');
}

export function summarizeStem(stem: string): string {
  const textOnly = stem
    .replace(DATA_IMAGE_MARKDOWN_RE, ' ')
    .replace(/<img\b[^>]*>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (textOnly === '') return '[图片题]';
  return stem
    .replace(DATA_IMAGE_MARKDOWN_RE, '[图片]')
    .replace(/<img\b[^>]*>/gi, '[图片]')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 作答是否非空（未作答判定）：空串/纯空白/空数组/null 均视为未作答。
 * 主进程 saveAnswer 与渲染层 submitCurrent 共用同一口径：
 * 只有浏览未作答的题只记录用时，不计入已答、不判分（不污染错题池与正确率）。
 */
export function hasAnswerValue(answer: string | readonly string[] | null | undefined): boolean {
  if (answer === null || answer === undefined) return false;
  if (typeof answer === 'string') return answer.trim().length > 0;
  return answer.some((item) => item.trim().length > 0);
}

/**
 * 判断题正确答案的展示文本：题库答案可能是字母（A/B），带选项文本时显示为「B（错误）」，
 * 文本答案（对/错/正确/错误）原样显示。
 */
export function describeTrueFalseAnswer(
  correctAnswer: string | readonly string[] | null | undefined,
  options?: Readonly<Record<string, string>> | null
): string {
  if (correctAnswer === null || correctAnswer === undefined) return '—';
  const raw = (Array.isArray(correctAnswer) ? (correctAnswer[0] ?? '') : correctAnswer).trim();
  const text = options?.[raw.toUpperCase()];
  return text !== undefined ? `${raw.toUpperCase()}（${text}）` : raw;
}
