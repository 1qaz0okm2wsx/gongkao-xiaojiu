/**
 * tests/drillAi.test.ts — F-6「AI 优化专题选题」修复回归（真实 SQLite + stub fetch）。
 *
 * 修复点：
 * 1) prompt 的「薄弱知识点」来自真实 subModule 正确率统计（不再是模块名如 verbal）；
 * 2) AI 候选池是排序后的前 DRILL_AI_CANDIDATE_LIMIT 题，而不是规则已选出的 10–20 题。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { QuestionImportDto } from '@shared/types';

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b.toString()
  }
}));

import { closeDb, getDb, type DbContext } from '@main/db/client';
import { executeImport } from '@main/services/importer';
import { saveAiConfig } from '@main/services/aiService';
import { generateDrill, generateDrillWithAi } from '@main/services/drillService';
import { DRILL_AI_CANDIDATE_LIMIT } from '@shared/constants';
import type { ExamModule } from '@shared/types';

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-drill-ai-'));
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'test.db');
  saveAiConfig(getDb(), {
    provider: 'openai_compatible',
    baseUrl: 'http://127.0.0.1:9/never-used',
    model: 'drill-test-model',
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

function seedTopic(
  ctx: DbContext,
  prefix: string,
  module: ExamModule,
  subModule: string,
  count: number
): string[] {
  const dtos: QuestionImportDto[] = Array.from({ length: count }, (_, i) => ({
    type: 'single_choice',
    stem: `${prefix} 第 ${i + 1} 题：关于该知识点的说法正确的是？`,
    options: { A: '选项甲', B: '选项乙', C: '选项丙', D: '选项丁' },
    correctAnswer: 'A',
    explanation: '解析略',
    module,
    subModule,
    difficulty: 3,
    source: `AI专题测试-${prefix}`,
    year: 2025,
    externalId: `${prefix}-${i}`
  }));
  const summary = executeImport(ctx, dtos, 'skip', null, true, {
    sourceFile: `test:${prefix}`,
    format: 'json'
  });
  expect(summary.failed).toEqual([]);
  const rows = ctx.raw
    .prepare(
      `SELECT id, external_id FROM questions WHERE external_id LIKE ? ORDER BY external_id`
    )
    .all(`${prefix}-%`) as Array<{ id: string; external_id: string }>;
  expect(rows).toHaveLength(count);
  return rows.map((r) => r.id);
}

function stubLlm(
  selectedIds: string[],
  captured: string[]
): void {
  vi.stubGlobal('fetch', (async (_url: unknown, init?: RequestInit) => {
    const rawBody = typeof init?.body === 'string' ? init.body : '{}';
    const body = JSON.parse(rawBody) as {
      messages?: Array<{ role?: string; content?: string }>;
    };
    for (const message of body.messages ?? []) {
      if (typeof message.content === 'string') captured.push(message.content);
    }
    return new Response(
      JSON.stringify({ choices: [{ message: { content: JSON.stringify(selectedIds) } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch);
}

describe('F-6 AI 优化专题选题', () => {
  it('prompt 的薄弱知识点来自真实 subModule 正确率（不再是模块名 verbal）', async () => {
    const ctx = getDb();
    const weakIds = seedTopic(ctx, 'f6-weak', 'verbal', '选词填空', 3);
    const strongIds = seedTopic(ctx, 'f6-strong', 'verbal', '片段阅读', 9);
    // 用真实会话作答：选词填空全部答错（正确率 0），片段阅读全部答对（100%）
    const { startSession, saveAnswer } = await import('@main/services/sessionService');
    const wrongSession = startSession(ctx, {
      mode: 'sequential',
      title: 'F6 选词填空错题',
      questionIds: weakIds
    });
    for (const id of weakIds) {
      saveAnswer(ctx, {
        sessionId: wrongSession.sessionId,
        questionId: id,
        userAnswer: 'B',
        timeSpentSeconds: 5,
        markedUncertain: false,
        markedFavorite: false
      });
    }
    const rightSession = startSession(ctx, {
      mode: 'sequential',
      title: 'F6 片段阅读对题',
      questionIds: strongIds
    });
    for (const id of strongIds) {
      saveAnswer(ctx, {
        sessionId: rightSession.sessionId,
        questionId: id,
        userAnswer: 'A',
        timeSpentSeconds: 5,
        markedUncertain: false,
        markedFavorite: false
      });
    }

    const captured: string[] = [];
    stubLlm([...weakIds, ...strongIds.slice(0, 7)], captured);
    const result = await generateDrillWithAi(ctx, {
      targetModule: 'verbal',
      count: 10,
      useAi: true
    });
    expect(result.degraded).toBe(false);
    expect(result.drill.generatedBy).toBe('ai');

    const prompt = captured.find((text) => text.includes('薄弱知识点')) ?? '';
    expect(prompt).toContain('薄弱知识点：选词填空');
    expect(prompt).not.toContain('薄弱知识点：verbal');
  });

  it('AI 候选池包含被规则淘汰的题（可选出规则 10 题之外的候选题）', async () => {
    const ctx = getDb();
    const weakIds = seedTopic(ctx, 'f6b-weak', 'judgment', '图形推理', 3);
    const strongIds = seedTopic(ctx, 'f6b-strong', 'judgment', '逻辑判断', 9);
    const { startSession, saveAnswer } = await import('@main/services/sessionService');
    const wrongSession = startSession(ctx, {
      mode: 'sequential',
      title: 'F6B 图形推理错题',
      questionIds: weakIds
    });
    for (const id of weakIds) {
      saveAnswer(ctx, {
        sessionId: wrongSession.sessionId,
        questionId: id,
        userAnswer: 'B',
        timeSpentSeconds: 5,
        markedUncertain: false,
        markedFavorite: false
      });
    }

    const input = { targetModule: 'judgment' as const, count: 10, useAi: true };
    const rule = generateDrill(ctx, input, { persist: false });
    const ruleSet = new Set(rule.drill.questionIds);
    const allIds = [...weakIds, ...strongIds];
    const outside = allIds.find((id) => !ruleSet.has(id));
    expect(outside).toBeDefined();
    if (outside === undefined) return;

    const captured: string[] = [];
    stubLlm([outside, ...rule.drill.questionIds.slice(0, 9)], captured);
    const result = await generateDrillWithAi(ctx, input);
    expect(result.degraded).toBe(false);
    expect(result.drill.questionIds).toContain(outside);
    const prompt = captured.find((text) => text.includes('候选题池')) ?? '';
    expect(prompt).toContain('共 12 题');
  });

  it('AI 不可用时降级回规则结果（回归保护）', async () => {
    const ctx = getDb();
    seedTopic(ctx, 'f6c', 'quantitative', '数学运算', 12);
    vi.stubGlobal('fetch', (async () => {
      throw new Error('network down');
    }) as typeof fetch);

    const input = { targetModule: 'quantitative' as const, count: 10, useAi: true };
    const rule = generateDrill(ctx, input, { persist: false });
    const result = await generateDrillWithAi(ctx, input);
    expect(result.degraded).toBe(true);
    expect(result.drill.questionIds).toEqual(rule.drill.questionIds);
  });

  it('候选池超过 DRILL_AI_CANDIDATE_LIMIT 时截断为上限题数', async () => {
    const ctx = getDb();
    const ids = seedTopic(ctx, 'f6d', 'data_analysis', '资料分析', DRILL_AI_CANDIDATE_LIMIT + 10);
    const captured: string[] = [];
    stubLlm([ids[0] ?? ''], captured);
    const result = await generateDrillWithAi(ctx, {
      targetModule: 'data_analysis',
      count: 10,
      useAi: true
    });
    expect(result.degraded).toBe(false);
    const prompt = captured.find((text) => text.includes('候选题池')) ?? '';
    expect(prompt).toContain(`共 ${DRILL_AI_CANDIDATE_LIMIT} 题`);
  });
});
