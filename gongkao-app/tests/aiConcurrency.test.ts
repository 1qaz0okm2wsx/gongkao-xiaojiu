/**
 * tests/aiConcurrency.test.ts — AI 并发控制（P0-4）单元测试。
 *
 * in-flight 去重：并发的 N 次相同输入调用只产生 1 次真实 LLM 请求。
 * 用 vi.stubGlobal 替换 fetch，统计真实请求次数。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi, afterEach } from 'vitest';

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b.toString()
  }
}));

import { closeDb, getDb } from '@main/db/client';
import { saveAiConfig, getAiConfigView, callLlm } from '@main/services/aiService';

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-ai-test-'));
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'test.db');
  // 配置一个虚拟 AI（fetch 被 stub，不会真实出网）
  const ctx = getDb();
  saveAiConfig(ctx, {
    provider: 'openai_compatible',
    baseUrl: 'http://127.0.0.1:9/never-used',
    model: 'test-model',
    apiKey: ''
  });
});

afterAll(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  rmSync(tmpDir, { recursive: true, force: true });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function fakeFetchResponse(delayMs: number): typeof fetch {
  return (async () => {
    await new Promise((r) => setTimeout(r, delayMs));
    return new Response(
      JSON.stringify({ choices: [{ message: { content: '讲解内容' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;
}

describe('AI in-flight 并发去重（P0-4）', () => {
  it('相同输入的并发调用只产生 1 次真实 LLM 请求', async () => {
    let fetchCount = 0;
    vi.stubGlobal('fetch', (async (...args: Parameters<typeof fetch>) => {
      fetchCount += 1;
      return fakeFetchResponse(50)(...args);
    }) as typeof fetch);

    const ctx = getDb();
    const messages = [{ role: 'user' as const, content: '同一个问题' }];
    // 并发 5 次相同调用
    const results = await Promise.all([
      callLlm(ctx, messages),
      callLlm(ctx, messages),
      callLlm(ctx, messages),
      callLlm(ctx, messages),
      callLlm(ctx, messages)
    ]);
    expect(fetchCount).toBe(1);
    for (const r of results) expect(r.content).toBe('讲解内容');
  });

  it('首尾相同、仅中段不同的长文本不会误命中同一份缓存', async () => {
    let fetchCount = 0;
    vi.stubGlobal('fetch', (async (...args: Parameters<typeof fetch>) => {
      fetchCount += 1;
      return fakeFetchResponse(20)(...args);
    }) as typeof fetch);
    const ctx = getDb();
    const head = '甲'.repeat(64);
    const tail = '乙'.repeat(64);
    await Promise.all([
      callLlm(ctx, [{ role: 'user' as const, content: `${head}中段一${tail}` }]),
      callLlm(ctx, [{ role: 'user' as const, content: `${head}中段二${tail}` }])
    ]);
    expect(fetchCount).toBe(2);
  });

  it('不同输入各自产生独立请求（不互相吞掉）', async () => {
    let fetchCount = 0;
    vi.stubGlobal('fetch', (async (...args: Parameters<typeof fetch>) => {
      fetchCount += 1;
      return fakeFetchResponse(30)(...args);
    }) as typeof fetch);

    const ctx = getDb();
    await Promise.all([
      callLlm(ctx, [{ role: 'user' as const, content: '问题甲' }]),
      callLlm(ctx, [{ role: 'user' as const, content: '问题乙' }])
    ]);
    expect(fetchCount).toBe(2);
  });

  it('请求失败时 in-flight 记录被清理，后续调用可重试', async () => {
    vi.stubGlobal('fetch', (async () => {
      throw new Error('network down');
    }) as typeof fetch);

    const ctx = getDb();
    const messages = [{ role: 'user' as const, content: '会失败的问题' }];
    await expect(callLlm(ctx, messages)).rejects.toThrow();

    // 恢复网络后应能重新调用（in-flight 已清理）
    let recovered = 0;
    vi.stubGlobal('fetch', (async (...args: Parameters<typeof fetch>) => {
      recovered += 1;
      return fakeFetchResponse(10)(...args);
    }) as typeof fetch);
    const ok = await callLlm(ctx, messages);
    expect(ok.content).toBe('讲解内容');
    expect(recovered).toBe(1);
  });
  it('空 apiKey 保持旧密钥；clearApiKey=true 才真正删除', () => {
    const ctx = getDb();
    saveAiConfig(ctx, {
      provider: 'openai_compatible',
      baseUrl: 'http://127.0.0.1:9/never-used',
      model: 'test-model',
      apiKey: 'sk-old'
    });
    expect(getAiConfigView(ctx).hasKey).toBe(true);
    saveAiConfig(ctx, {
      provider: 'openai_compatible',
      baseUrl: 'http://127.0.0.1:9/never-used',
      model: 'test-model',
      apiKey: ''
    });
    expect(getAiConfigView(ctx).hasKey).toBe(true);
    saveAiConfig(ctx, {
      provider: 'openai_compatible',
      baseUrl: 'http://127.0.0.1:9/never-used',
      model: 'test-model',
      apiKey: '',
      clearApiKey: true
    });
    expect(getAiConfigView(ctx).hasKey).toBe(false);
  });

  it('切换 provider/baseUrl 后不会复用旧密钥', async () => {
    const ctx = getDb();
    saveAiConfig(ctx, {
      provider: 'openai_compatible',
      baseUrl: 'http://127.0.0.1:9/old-endpoint',
      model: 'old-model',
      apiKey: 'sk-old-target'
    });
    saveAiConfig(ctx, {
      provider: 'openai_compatible',
      baseUrl: 'http://127.0.0.1:10/new-endpoint',
      model: 'new-model',
      apiKey: ''
    });
    expect(getAiConfigView(ctx).baseUrl).toContain('new-endpoint');
    expect(getAiConfigView(ctx).hasKey).toBe(false);

    let authorization: unknown;
    vi.stubGlobal('fetch', (async (_url: string, init?: RequestInit) => {
      authorization = (init?.headers as Record<string, string> | undefined)?.['Authorization'];
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '新端点回复' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch);

    const result = await callLlm(ctx, [{ role: 'user', content: '切换端点密钥隔离测试' }]);
    expect(result.content).toBe('新端点回复');
    expect(authorization).toBeUndefined();
  });

  it('同一端点留空 apiKey 仍保持旧密钥', () => {
    const ctx = getDb();
    saveAiConfig(ctx, {
      provider: 'openai_compatible',
      baseUrl: 'http://127.0.0.1:9/same-endpoint',
      model: 'test-model',
      apiKey: 'sk-same-target'
    });
    expect(getAiConfigView(ctx).hasKey).toBe(true);
    saveAiConfig(ctx, {
      provider: 'openai_compatible',
      baseUrl: 'http://127.0.0.1:9/same-endpoint',
      model: 'test-model',
      apiKey: ''
    });
    expect(getAiConfigView(ctx).hasKey).toBe(true);
  });

});
