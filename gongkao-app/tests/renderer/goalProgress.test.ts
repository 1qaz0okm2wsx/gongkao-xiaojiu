/**
 * tests/renderer/goalProgress.test.ts — F-7 学习目标展示纯函数（node 环境）。
 * 覆盖：目标总分达成、本地日期解析/格式化、考试倒计时、申论自评输入解析。
 */
import { describe, expect, it } from 'vitest';
import {
  DAY_MS,
  describeGoalProgress,
  examCountdown,
  formatLocalDate,
  parseLocalDate,
  parseSelfScore
} from '@renderer/lib/goalProgress';

describe('describeGoalProgress 目标总分达成（F-7）', () => {
  it('未作答返回 null（不编造达成情况）', () => {
    expect(describeGoalProgress(0, 70, false)).toBeNull();
  });

  it('低于目标显示还差几分；达到/超过目标显示已达成', () => {
    expect(describeGoalProgress(62, 70, true)).toEqual({
      achieved: false,
      delta: 8,
      label: '还差 8 分'
    });
    expect(describeGoalProgress(70, 70, true)?.achieved).toBe(true);
    expect(describeGoalProgress(72, 70, true)).toMatchObject({ achieved: true, delta: 0 });
    expect(describeGoalProgress(72, 70, true)?.label).toContain('已达成');
  });
});

describe('本地日期解析 / 格式化（时区安全）', () => {
  it('YYYY-MM-DD 往返一致，且按本地自然日 00:00 解析', () => {
    const ts = parseLocalDate('2026-12-31');
    expect(ts).not.toBeNull();
    const date = new Date(ts ?? 0);
    expect(date.getFullYear()).toBe(2026);
    expect(date.getMonth()).toBe(11);
    expect(date.getDate()).toBe(31);
    expect(date.getHours()).toBe(0);
    expect(formatLocalDate(ts ?? 0)).toBe('2026-12-31');
  });

  it('非法日期返回 null；非法时间戳格式化为空串', () => {
    expect(parseLocalDate('2026-02-30')).toBeNull();
    expect(parseLocalDate('2026-13-01')).toBeNull();
    expect(parseLocalDate('2026/12/31')).toBeNull();
    expect(parseLocalDate('')).toBeNull();
    expect(formatLocalDate(Number.NaN)).toBe('');
  });
});

describe('examCountdown 考试倒计时（F-7）', () => {
  const now = new Date(2026, 11, 30, 10, 30).getTime();

  it('未设置返回 null', () => {
    expect(examCountdown(null, now)).toBeNull();
  });

  it('明天 → 还有 1 天；今天 → 今天考试；昨天 → 已过 1 天', () => {
    const tomorrow = new Date(2026, 11, 31).getTime();
    expect(examCountdown(tomorrow, now)).toEqual({ days: 1, label: '距考试还有 1 天' });
    const today = new Date(2026, 11, 30, 23, 59).getTime();
    expect(examCountdown(today, now)).toEqual({ days: 0, label: '今天考试' });
    const yesterday = new Date(2026, 11, 29).getTime();
    expect(examCountdown(yesterday, now)).toEqual({ days: -1, label: '考试已过 1 天' });
  });

  it('倒计时按本地自然日差计算，不受时刻影响', () => {
    const exam = new Date(2026, 11, 30).getTime();
    const earlyMorning = new Date(2026, 11, 30, 0, 0, 1).getTime();
    expect(examCountdown(exam, earlyMorning)?.days).toBe(0);
    const nextMidnight = new Date(2026, 11, 31, 0, 0, 1).getTime();
    expect(examCountdown(exam, nextMidnight)?.days).toBe(-1);
    expect(DAY_MS).toBe(86_400_000);
  });
});

describe('parseSelfScore 申论自评输入解析（F-7）', () => {
  it('空 / 非数字 → null', () => {
    expect(parseSelfScore('')).toBeNull();
    expect(parseSelfScore('   ')).toBeNull();
    expect(parseSelfScore('abc')).toBeNull();
  });

  it('取整并 clamp 到 0–100', () => {
    expect(parseSelfScore('72')).toBe(72);
    expect(parseSelfScore('72.6')).toBe(73);
    expect(parseSelfScore('120')).toBe(100);
    expect(parseSelfScore('-3')).toBe(0);
    expect(parseSelfScore(' 85 ')).toBe(85);
  });
});
