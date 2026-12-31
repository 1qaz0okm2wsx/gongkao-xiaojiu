/**
 * tests/aiCost.test.ts — F-17：AI 调用成本控制（max_tokens、usage 透传、响应缓存、取消）。
 * fetch 全部 stub，不真实出网。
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
  callLlm,
  cancelActiveAiRequests,
  clearAiResponseCache,
  saveAiConfig
} from '@main/services/aiService';
import { AI_CACHE_MAX_ENTRIES, AI_MAX_OUTPUT_TOKENS } from '@shared/constants';
import { reqSchemas } from '@main/ipc/schemas';

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-ai-cost-'));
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
    baseUrl: 'http://127.0.0.1:9/cost-test',
    model: 'cost-model',
    apiKey: ''
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function okResponse(content: string, usage?: Record<string, number>): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content } }],
      ...(usage === undefined ? {} : { usage })
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

describe('F-17 AI 成本控制', () => {
  it('请求体带 max_tokens 上限，usage 原样透传', async () => {
    let body: Record<string, unknown> | null = null;
    vi.stubGlobal('fetch', (async (_url: string, init?: RequestInit) => {
      body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return okResponse('讲解', { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
    }) as typeof fetch);

    const result = await callLlm(getDb(), [{ role: 'user', content: '成本测试一' }]);
    expect(body).not.toBeNull();
    expect(body?.['max_tokens']).toBe(AI_MAX_OUTPUT_TOKENS);
    expect(body?.['temperature']).toBe(0.3);
    expect(body?.['stream']).toBe(false);
    expect(result.usage).toEqual({ promptTokens: 10, completionTokens: 5, totalTokens: 15 });
    expect(result.reused).toBe(false);
    expect(result.cached).toBe(false);
  });

  it('服务端未返回 usage 时为 null（不猜数）', async () => {
    vi.stubGlobal('fetch', (async () => okResponse('无用量')) as typeof fetch);
    const result = await callLlm(getDb(), [{ role: 'user', content: '成本测试二' }]);
    expect(result.usage).toBeNull();
  });

  it('相同输入命中响应缓存（10 分钟内只真实请求 1 次），clearAiResponseCache 后重新请求', async () => {
    let fetchCount = 0;
    vi.stubGlobal('fetch', (async () => {
      fetchCount += 1;
      return okResponse('缓存内容', { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 });
    }) as typeof fetch);

    const ctx = getDb();
    const messages = [{ role: 'user' as const, content: '响应缓存问题' }];
    const first = await callLlm(ctx, messages);
    const second = await callLlm(ctx, messages);
    expect(fetchCount).toBe(1);
    expect(first.cached).toBe(false);
    expect(second.cached).toBe(true);
    expect(second.reused).toBe(true);
    expect(second.content).toBe(first.content);
    expect(second.usage).toEqual(first.usage);
    expect(second.model).toBe(first.model);

    clearAiResponseCache();
    const third = await callLlm(ctx, messages);
    expect(fetchCount).toBe(2);
    expect(third.cached).toBe(false);
    expect(third.reused).toBe(false);
  });

  it('缓存条目超过上限时淘汰最旧条目', async () => {
    let fetchCount = 0;
    vi.stubGlobal('fetch', (async () => {
      fetchCount += 1;
      return okResponse('x');
    }) as typeof fetch);
    const ctx = getDb();
    const call = (i: number) => callLlm(ctx, [{ role: 'user' as const, content: `淘汰测试-${i}` }]);

    await call(0);
    expect(fetchCount).toBe(1);
    // 再填入 AI_CACHE_MAX_ENTRIES 个不同 key → 最旧的「淘汰测试-0」被淘汰
    for (let i = 1; i <= AI_CACHE_MAX_ENTRIES; i += 1) {
      await call(i);
    }
    expect(fetchCount).toBe(AI_CACHE_MAX_ENTRIES + 1);
    await call(0);
    expect(fetchCount).toBe(AI_CACHE_MAX_ENTRIES + 2);
    // 最近的条目仍在缓存中
    await call(AI_CACHE_MAX_ENTRIES);
    expect(fetchCount).toBe(AI_CACHE_MAX_ENTRIES + 2);
  }, 20_000);

  it('cancelActiveAiRequests 中止进行中的请求：不重试且报「已取消 AI 请求」', async () => {
    let fetchCount = 0;
    vi.stubGlobal('fetch', ((_url: string, init?: RequestInit) => {
      fetchCount += 1;
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        const abort = (): void => {
          const error = new Error('This operation was aborted');
          error.name = 'AbortError';
          reject(error);
        };
        if (signal?.aborted === true) abort();
        else signal?.addEventListener('abort', abort);
      });
    }) as typeof fetch);

    const pending = callLlm(getDb(), [{ role: 'user', content: '将被取消的请求' }]);
    // 等 fetch 真正被调用
    for (let i = 0; i < 50 && fetchCount === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(fetchCount).toBe(1);
    expect(cancelActiveAiRequests()).toBe(1);
    await expect(pending).rejects.toThrow(/已取消 AI 请求/);
    expect(fetchCount).toBe(1);

    // 取消不会污染缓存：同一问题之后仍可正常请求
    vi.stubGlobal('fetch', (async () => {
      fetchCount += 1;
      return okResponse('取消后重试成功');
    }) as typeof fetch);
    const after = await callLlm(getDb(), [{ role: 'user', content: '将被取消的请求' }]);
    expect(after.content).toBe('取消后重试成功');
    expect(fetchCount).toBe(2);
  });

  it('ai:cancel 渠道已注册 schema 且 handler 返回 ok', async () => {
    expect(reqSchemas['ai:cancel'].parse({})).toEqual({});
    const { contentHandlers } = await import('@main/ipc/handlers/contentHandlers');
    const handler = contentHandlers['ai:cancel'] as unknown as
      | ((payload: Record<string, never>) => { ok: boolean })
      | undefined;
    expect(handler).toBeTypeOf('function');
    expect(handler?.({})).toEqual({ ok: true });
  });
});
