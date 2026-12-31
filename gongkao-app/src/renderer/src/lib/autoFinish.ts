import { MIN_COUNTDOWN_SECONDS } from '@shared/constants';

/**
 * 倒计时自动交卷的纯逻辑（从 PracticePage 抽出以便单元测试）。
 *
 * 为什么重试收敛在 withBoundedRetry、而不是交给每秒 check 无限重试：
 * check 的节拍是 1s，若只在失败时复位 autoFinishRef，下一秒就会再开一轮；
 * 主进程持续失败（数据库锁、磁盘满）时等于每秒打一次 session:finish 的无限重试。
 * 这里做有界重试（默认 3 次 / 间隔 1s），耗尽后由调用方保留终点闩并提示手动交卷。
 */
export const AUTO_FINISH_MAX_ATTEMPTS = 3;
export const AUTO_FINISH_RETRY_DELAY_MS = 1000;

export interface CountdownClockInput {
  startedAt: number;
  durationSeconds: number;
  pausedTotalMs: number;
  now: number;
  /** 历史/绕过 UI 创建的会话 durationSeconds 可能小于最小值；显示与自动交卷必须用同一口径。 */
  minCountdownSeconds?: number;
}

/** 剩余秒数：与 <Timer> 显示同一口径（`Math.max(MIN_COUNTDOWN_SECONDS, durationSeconds) - elapsed`）。 */
export function countdownRemainingSeconds(input: CountdownClockInput): number {
  const elapsed = Math.max(
    0,
    Math.floor((input.now - input.startedAt - input.pausedTotalMs) / 1000)
  );
  const limitSeconds = Math.max(
    input.minCountdownSeconds ?? MIN_COUNTDOWN_SECONDS,
    input.durationSeconds
  );
  return limitSeconds - elapsed;
}

export interface AutoFinishGuardInput extends Omit<CountdownClockInput, 'durationSeconds'> {
  durationSeconds: number | null;
  paused: boolean;
  reviewMode: boolean;
  hasFinished: boolean;
  /** 已经触发过自动交卷（无论成败）时不再重复触发。 */
  autoFinishRequested: boolean;
}

/** 是否应当由倒计时归零触发自动交卷。 */
export function shouldAutoFinish(input: AutoFinishGuardInput): boolean {
  if (
    input.durationSeconds === null ||
    input.paused ||
    input.reviewMode ||
    input.hasFinished ||
    input.autoFinishRequested
  ) {
    return false;
  }
  return (
    countdownRemainingSeconds({
      startedAt: input.startedAt,
      durationSeconds: input.durationSeconds,
      pausedTotalMs: input.pausedTotalMs,
      now: input.now,
      ...(input.minCountdownSeconds === undefined
        ? {}
        : { minCountdownSeconds: input.minCountdownSeconds })
    }) <= 0
  );
}

export interface BoundedRetryOptions {
  maxAttempts: number;
  delayMs: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface BoundedRetryResult<T> {
  result: T | null;
  attempts: number;
}

/**
 * 有界重试：attempt 返回 null 视为失败；成功立即返回；
 * 仅在上一次失败且还有预算时等待 delayMs（最后一次失败后不再等待）。
 */
export async function withBoundedRetry<T>(
  attempt: (attemptNumber: number) => Promise<T | null>,
  options: BoundedRetryOptions
): Promise<BoundedRetryResult<T>> {
  const maxAttempts = Number.isFinite(options.maxAttempts)
    ? Math.max(1, Math.floor(options.maxAttempts))
    : 1;
  const sleep =
    options.sleep ??
    ((ms: number): Promise<void> =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));
  let attempts = 0;
  for (let attemptNumber = 1; attemptNumber <= maxAttempts; attemptNumber += 1) {
    attempts = attemptNumber;
    const result = await attempt(attemptNumber);
    if (result !== null) return { result, attempts };
    if (attemptNumber < maxAttempts) await sleep(options.delayMs);
  }
  return { result: null, attempts };
}
