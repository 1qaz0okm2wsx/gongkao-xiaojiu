/**
 * tests/aiRetry.test.ts — F-18：AI 请求按错误类型重试（纯函数判定 + 真实 callLlm 重试行为）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b.toString()
  }
}));

import { closeDb, getDb } from '@main/db/client';
import {
  AiUnavailableError,
  aiRetryDelayMs,
  callLlm,
  clearAiResponseCache,
  isRetryableAiStatus,
  saveAiConfig
} from '@main/services/aiService';
import { AI_RETRY_BASE_DELAY_MS, AI_RETRY_MAX_DELAY_MS } from '@shared/constants';

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-ai-retry-'));
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'test.db');
});

afterAll(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  clearAiResponseCache();
  saveAiConfig(getDb(), {
    provider: 'openai_compatible',
    baseUrl: 'http://127.0.0.1:9/retry-test',
    model: 'retry-model',
    apiKey: ''
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function ok(): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content: '重试成功' } }] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  });
}

function statusError(status: number, retryAfter?: string): Response {
  return new Response('{}', {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...(retryAfter === undefined ? {} : { 'retry-after': retryAfter })
    }
  });
}

describe('F-18 重试策略纯函数', () => {
  it('isRetryableAiStatus：仅 408 / 425 / 429 / 5xx 可重试', () => {
    for (const status of [408, 425, 429, 500, 502, 503, 599]) {
      expect(isRetryableAiStatus(status)).toBe(true);
    }
    for (const status of [400, 401, 403, 404, 409, 422, 600]) {
      expect(isRetryableAiStatus(status)).toBe(false);
    }
  });

  it('aiRetryDelayMs：指数退避封顶 4s，Retry-After 优先且封顶 5s', () => {
    expect(aiRetryDelayMs(0, null)).toBe(AI_RETRY_BASE_DELAY_MS);
    expect(aiRetryDelayMs(1, null)).toBe(AI_RETRY_BASE_DELAY_MS * 2);
    expect(aiRetryDelayMs(2, null)).toBe(AI_RETRY_BASE_DELAY_MS * 4);
    expect(aiRetryDelayMs(10, null)).toBe(AI_RETRY_MAX_DELAY_MS);
    expect(aiRetryDelayMs(0, 2)).toBe(2000);
    expect(aiRetryDelayMs(0, 10)).toBe(5000);
    expect(aiRetryDelayMs(0, 0)).toBe(0);
    expect(aiRetryDelayMs(-1, null)).toBe(AI_RETRY_BASE_DELAY_MS);
  });
});

describe('F-18 callLlm 重试行为', () => {
  it('400 / 404 不重试，只发 1 次请求并抛出带 status 的 AiUnavailableError', async () => {
    for (const status of [400, 404]) {
      clearAiResponseCache();
      let fetchCount = 0;
      vi.stubGlobal('fetch', (async () => {
        fetchCount += 1;
        return statusError(status);
      }) as typeof fetch);
      const error = await callLlm(getDb(), [
        { role: 'user', content: `不可重试-${status}` }
      ]).catch((e: unknown) => e);
      expect(fetchCount).toBe(1);
      expect(error).toBeInstanceOf(AiUnavailableError);
      expect((error as AiUnavailableError).status).toBe(status);
      expect((error as AiUnavailableError).retryable).toBe(false);
      expect((error as Error).message).toContain(String(status));
    }
  });

  it('429（带 Retry-After）后成功：共请求 2 次', async () => {
    let fetchCount = 0;
    const started = Date.now();
    vi.stubGlobal('fetch', (async () => {
      fetchCount += 1;
      return fetchCount === 1 ? statusError(429, '0') : ok();
    }) as typeof fetch);
    const result = await callLlm(getDb(), [{ role: 'user', content: '限流后成功' }]);
    expect(fetchCount).toBe(2);
    expect(result.content).toBe('重试成功');
    // Retry-After: 0 → 不等待指数退避
    expect(Date.now() - started).toBeLessThan(AI_RETRY_BASE_DELAY_MS);
  });

  it('500 后成功：共请求 2 次；连续 500 超过重试次数后抛出 status=500', async () => {
    let fetchCount = 0;
    vi.stubGlobal('fetch', (async () => {
      fetchCount += 1;
      return fetchCount === 1 ? statusError(500, '0') : ok();
    }) as typeof fetch);
    const result = await callLlm(getDb(), [{ role: 'user', content: '500 后成功' }]);
    expect(fetchCount).toBe(2);
    expect(result.content).toBe('重试成功');

    clearAiResponseCache();
    fetchCount = 0;
    vi.stubGlobal('fetch', (async () => {
      fetchCount += 1;
      return statusError(500, '0');
    }) as typeof fetch);
    const error = await callLlm(getDb(), [{ role: 'user', content: '一直 500' }]).catch(
      (e: unknown) => e
    );
    expect(fetchCount).toBe(2);
    expect(error).toBeInstanceOf(AiUnavailableError);
    expect((error as AiUnavailableError).status).toBe(500);
    expect((error as AiUnavailableError).retryable).toBe(true);
  });

  it('网络错误重试 1 次：第一次抛 TypeError、第二次成功则正常返回', async () => {
    let fetchCount = 0;
    vi.stubGlobal('fetch', (async () => {
      fetchCount += 1;
      if (fetchCount === 1) throw new TypeError('network down');
      return ok();
    }) as typeof fetch);
    const result = await callLlm(getDb(), [{ role: 'user', content: '网络抖动后成功' }]);
    expect(fetchCount).toBe(2);
    expect(result.content).toBe('重试成功');
  });

  it('响应格式无法解析（缺 content）不重试', async () => {
    let fetchCount = 0;
    vi.stubGlobal('fetch', (async () => {
      fetchCount += 1;
      return new Response(JSON.stringify({ choices: [{}] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }) as typeof fetch);
    const error = await callLlm(getDb(), [{ role: 'user', content: '格式错误不重试' }]).catch(
      (e: unknown) => e
    );
    expect(fetchCount).toBe(1);
    expect(error).toBeInstanceOf(AiUnavailableError);
    expect((error as AiUnavailableError).retryable).toBe(false);
  });
});
