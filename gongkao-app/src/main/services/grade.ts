/**
 * services/grade.ts — 判分纯函数（提示词 4：主进程计算 is_correct，不信任渲染进程）。
 */
import {
  isSubjectiveQuestionType,
  type QuestionOptions,
  type QuestionType
} from '@shared/types';

// 全角标点 -> 半角（填空判分防误判：用户答半角逗号而题库为全角应视为相同）
const FULL_TO_HALF: Record<string, string> = {
  '，': ',',
  '、': ',',
  '；': ';',
  '：': ':',
  '？': '?',
  '！': '!',
  '（': '(',
  '）': ')',
  '“': '"',
  '”': '"',
  '‘': "'",
  '’': "'"
};

function normalizeText(value: string): string {
  return value
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[，、；：？！（）”“‘’]/g, (ch) => FULL_TO_HALF[ch] ?? ch);
}

/**
 * 判断题答案归一化：对/错/T/F/true/false/正确/错误 -> 'true' | 'false'
 *
 * 题库中判断题答案常见三种写法：
 *   1. 文本：对/错、正确/错误、T/F、√/×；
 *   2. 选项字母 + 选项文本（如 A.正确 B.错误，答案 "B"）—— 经选项文本解析；
 *   3. 只有选项字母、没有选项文本 —— 按通行约定兜底 A=对、B=错（否则此类题永远被判错）。
 */
function normalizeTrueFalse(value: string, options?: QuestionOptions | null): string | null {
  const v = value.trim().toLowerCase();
  if (['对', '正确', 'true', 't', '√', '是', 'y', 'yes'].includes(v)) return 'true';
  if (['错', '错误', 'false', 'f', '×', '否', 'n', 'no'].includes(v)) return 'false';
  const letter = value.trim().toUpperCase();
  if (/^[A-H]$/.test(letter)) {
    const text = options?.[letter];
    if (text !== undefined) {
      const viaOption = normalizeTrueFalse(text);
      if (viaOption !== null) return viaOption;
    }
    if (letter === 'A') return 'true';
    if (letter === 'B') return 'false';
  }
  return null;
}

/**
 * 判分。主观题（subjective / essay）返回 null（未自动判分）。
 * @param userAnswer 渲染进程提交的作答（已过 Zod 校验）
 * @param correctAnswer 题库中的正确答案（JSON 解析后：string 或字母数组）
 * @param options 题目选项（判断题字母答案需经选项文本解析）
 */
export function gradeAnswer(
  type: QuestionType,
  userAnswer: string | readonly string[] | null,
  correctAnswer: string | readonly string[],
  options?: QuestionOptions | null
): boolean | null {
  if (isSubjectiveQuestionType(type)) return null;

  switch (type) {
    case 'single_choice': {
      if (typeof userAnswer !== 'string') return false;
      // 题库落库的选择题答案是归一化字母数组（normalizeChoiceAnswer），取首项比较
      const correct = Array.isArray(correctAnswer) ? (correctAnswer[0] ?? '') : correctAnswer;
      return normalizeText(userAnswer).toUpperCase() === normalizeText(correct).toUpperCase();
    }
    case 'multiple_choice': {
      if (userAnswer === null || userAnswer === undefined) return false;
      const rawUser = Array.isArray(userAnswer) ? [...userAnswer] : [String(userAnswer)];
      // P2-7：作答与答案都去重，['A','A','B'] 不再变成永远答不对
      const dedupe = (items: string[]): string[] => [...new Set(items)].sort();
      // 兼容历史脏数据：多选题答案曾被存成字符串（"AB" / "A,B"）。
      // 新导入已在 DTO 层拦截，但旧库可能仍有；这里统一拆成字母数组再逐项比较。
      const rawCorrect = Array.isArray(correctAnswer) ? correctAnswer : [correctAnswer];
      const correct = dedupe(
        rawCorrect.flatMap((item) => {
          const text = String(item).trim().toUpperCase();
          return /^[A-H]+$/.test(text) ? [...text] : text.split(/[,，、\s]+/).filter(Boolean);
        })
      );
      const user = dedupe(
        rawUser.flatMap((item) => {
          const text = item.trim().toUpperCase();
          return /^[A-H]+$/.test(text) ? [...text] : text.split(/[,，、\s]+/).filter(Boolean);
        })
      );
      if (correct.length !== user.length) return false;
      return correct.every((letter, i) => letter === user[i]);
    }
    case 'true_false': {
      if (typeof userAnswer !== 'string') return false;
      const user = normalizeTrueFalse(userAnswer, options);
      const correctRaw = Array.isArray(correctAnswer) ? (correctAnswer[0] ?? '') : correctAnswer;
      const correct = normalizeTrueFalse(correctRaw, options);
      // P2-6：作答或标准答案无法归一化为对/错时返回 null（未判分），不能误判为错
      if (user === null || correct === null) return null;
      return user === correct;
    }
    case 'fill_blank': {
      // 支持多空：正确答案与作答均可为 JSON 数组；作答框提示「多空用 | 分隔」，
      // 字符串里的 | 必须先拆成多空再逐空比较，否则按提示作答必然判错。
      const splitBlank = (value: string | readonly string[]): readonly string[] =>
        Array.isArray(value) ? value : String(value).split('|');
      const userParts = splitBlank(userAnswer ?? '');
      const correctParts = splitBlank(correctAnswer);
      if (userParts.length !== correctParts.length) return false;
      return correctParts.every((cp, i) => {
        const up = userParts[i];
        return up !== undefined && normalizeText(up) === normalizeText(cp);
      });
    }
    default:
      return null;
  }
}

/** 规范化选择题答案为排序字母数组（写库前统一形态） */
export function normalizeChoiceAnswer(answer: string | string[]): string[] {
  const list = Array.isArray(answer) ? answer : [answer];
  // P2-7：去重后再排序（与 questionExport 的去重口径一致），避免重复字母让答案永远匹配失败
  return [...new Set(list.map((s) => s.trim().toUpperCase()).filter((s) => s !== ''))].sort();
}
