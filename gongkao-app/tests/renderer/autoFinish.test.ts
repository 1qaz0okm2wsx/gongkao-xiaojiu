import { describe, expect, it } from 'vitest';
import {
  AUTO_FINISH_MAX_ATTEMPTS,
  AUTO_FINISH_RETRY_DELAY_MS,
  countdownRemainingSeconds,
  shouldAutoFinish,
  withBoundedRetry
} from '@renderer/lib/autoFinish';

describe('autoFinish 倒计时判定', () => {
  const base = {
    startedAt: 1_000_000,
    durationSeconds: 7_200,
    pausedTotalMs: 0,
    now: 1_000_000 + 7_000_000
  };

  it('countdownRemainingSeconds 与计时器同口径：扣除暂停时长、下限 120s 生效', () => {
    expect(countdownRemainingSeconds(base)).toBe(200);
    expect(countdownRemainingSeconds({ ...base, pausedTotalMs: 300_000 })).toBe(500);
    // 历史会话 durationSeconds < 120 时按最低 2 分钟计算（显示与自动交卷一致）
    expect(
      countdownRemainingSeconds({
        startedAt: 0,
        durationSeconds: 60,
        pausedTotalMs: 0,
        now: 119_000
      })
    ).toBe(1);
    expect(
      countdownRemainingSeconds({
        startedAt: 0,
        durationSeconds: 60,
        pausedTotalMs: 0,
        now: 120_000
      })
    ).toBe(0);
    // 时间未到起点按 0 秒已过处理
    expect(
      countdownRemainingSeconds({
        startedAt: 10_000,
        durationSeconds: 120,
        pausedTotalMs: 0,
        now: 9_000
      })
    ).toBe(120);
  });

  it('shouldAutoFinish 仅在倒计时归零且全部守卫条件满足时为 true', () => {
    const guard = {
      startedAt: 0,
      durationSeconds: 120,
      pausedTotalMs: 0,
      now: 119_000,
      paused: false,
      reviewMode: false,
      hasFinished: false,
      autoFinishRequested: false
    };
    expect(shouldAutoFinish(guard)).toBe(false);
    expect(shouldAutoFinish({ ...guard, now: 120_000 })).toBe(true);
    expect(shouldAutoFinish({ ...guard, now: 200_000, paused: true })).toBe(false);
    expect(shouldAutoFinish({ ...guard, now: 200_000, reviewMode: true })).toBe(false);
    expect(shouldAutoFinish({ ...guard, now: 200_000, hasFinished: true })).toBe(false);
    expect(shouldAutoFinish({ ...guard, now: 200_000, autoFinishRequested: true })).toBe(false);
    expect(shouldAutoFinish({ ...guard, durationSeconds: null, now: 200_000 })).toBe(false);
    expect(
      shouldAutoFinish({ ...guard, now: 120_000, pausedTotalMs: 10_000 })
    ).toBe(false);
    expect(
      shouldAutoFinish({ ...guard, now: 130_000, pausedTotalMs: 10_000, durationSeconds: 110 })
    ).toBe(true);
  });
});

describe('autoFinish 有界重试', () => {
  it('自动交卷：失败两次后成功，重试 3 次、等待 2 次且最后一次失败后不等待', async () => {
    const sleeps: number[] = [];
    const seen: number[] = [];
    const { result, attempts } = await withBoundedRetry<string>(
      async (attemptNumber) => {
        seen.push(attemptNumber);
        return attemptNumber === 3 ? 'ok' : null;
      },
      {
        maxAttempts: AUTO_FINISH_MAX_ATTEMPTS,
        delayMs: AUTO_FINISH_RETRY_DELAY_MS,
        sleep: async (ms) => {
          sleeps.push(ms);
        }
      }
    );
    expect(result).toBe('ok');
    expect(attempts).toBe(3);
    expect(seen).toEqual([1, 2, 3]);
    expect(sleeps).toEqual([AUTO_FINISH_RETRY_DELAY_MS, AUTO_FINISH_RETRY_DELAY_MS]);
  });

  it('自动交卷：全部失败时返回 null，尝试 3 次只等待 2 次', async () => {
    const sleeps: number[] = [];
    const { result, attempts } = await withBoundedRetry<string>(async () => null, {
      maxAttempts: AUTO_FINISH_MAX_ATTEMPTS,
      delayMs: AUTO_FINISH_RETRY_DELAY_MS,
      sleep: async (ms) => {
        sleeps.push(ms);
      }
    });
    expect(result).toBeNull();
    expect(attempts).toBe(3);
    expect(sleeps).toHaveLength(2);
  });

  it('手动交卷：预算 1 次，不等待；非法预算按 1 次处理', async () => {
    const sleeps: number[] = [];
    const sleep = async (ms: number): Promise<void> => {
      sleeps.push(ms);
    };
    const manual = await withBoundedRetry<string>(async () => null, {
      maxAttempts: 1,
      delayMs: 1000,
      sleep
    });
    expect(manual).toEqual({ result: null, attempts: 1 });
    const firstOk = await withBoundedRetry<string>(async () => 'done', {
      maxAttempts: AUTO_FINISH_MAX_ATTEMPTS,
      delayMs: 1000,
      sleep
    });
    expect(firstOk).toEqual({ result: 'done', attempts: 1 });
    const clamped = await withBoundedRetry<string>(async () => null, {
      maxAttempts: 0,
      delayMs: 1000,
      sleep
    });
    expect(clamped).toEqual({ result: null, attempts: 1 });
    expect(sleeps).toHaveLength(0);
  });
});
