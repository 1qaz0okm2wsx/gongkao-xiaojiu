/**
 * lib/goalProgress.ts — 学习目标 / 考试日期 / 申论自评的展示纯函数（F-7）。
 *
 * - describeGoalProgress：目标总分 vs 累计预测分（overview.scoreEstimate，累计口径、
 *   不受分析页时间筛选影响）；无作答返回 null（不编造「已达成」）。
 * - parseLocalDate / formatLocalDate / examCountdown：考试日期按本地自然日处理，
 *   不用 new Date('YYYY-MM-DD')（UTC 解析会造成 ±1 天偏移）。
 * - parseSelfScore：申论自评 0–100 整数输入解析（空 / 非法 → null，越界 clamp）。
 */
export const DAY_MS = 86_400_000;

export interface GoalProgress {
  achieved: boolean;
  /** 距离目标还差的分数（已达成时为 0） */
  delta: number;
  label: string;
}

export function describeGoalProgress(
  score: number,
  target: number,
  hasAnswers: boolean
): GoalProgress | null {
  if (!hasAnswers) return null;
  const safeTarget = Math.max(0, Math.round(target));
  const safeScore = Math.max(0, Math.round(score));
  if (safeScore >= safeTarget) {
    return { achieved: true, delta: 0, label: `已达成（${safeScore} ≥ ${safeTarget}）` };
  }
  const delta = safeTarget - safeScore;
  return { achieved: false, delta, label: `还差 ${delta} 分` };
}

/** 解析 YYYY-MM-DD 为本地时区当天 00:00 的时间戳；非法日期返回 null */
export function parseLocalDate(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    return null;
  }
  return date.getTime();
}

/** 时间戳 → 本地日期 YYYY-MM-DD（非法时间戳返回空串） */
export function formatLocalDate(timestamp: number): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function startOfLocalDay(timestamp: number): number {
  const date = new Date(timestamp);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** 考试日期倒计时（按本地自然日差计算）；未设置返回 null */
export function examCountdown(
  examDate: number | null,
  now: number
): { days: number; label: string } | null {
  if (examDate === null || !Number.isFinite(examDate)) return null;
  const diff = Math.round((startOfLocalDay(examDate) - startOfLocalDay(now)) / DAY_MS);
  if (diff > 0) return { days: diff, label: `距考试还有 ${diff} 天` };
  if (diff === 0) return { days: 0, label: '今天考试' };
  return { days: diff, label: `考试已过 ${Math.abs(diff)} 天` };
}

/** 申论自评输入解析：空或非数字 → null；其余四舍五入并 clamp 到 0–100 */
export function parseSelfScore(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.min(100, Math.round(num)));
}
