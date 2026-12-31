/**
 * tests/p2Fixes.test.ts — P2 批次 1（判分/计分/错题口径/墓碑/指纹/会话摘要/注册完整性）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => process.cwd(), getPath: () => '' },
  ipcMain: { handle: vi.fn() },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  BrowserWindow: class {}
}));

import { closeDb, getDb, type DbContext } from '@main/db/client';
import { scoreSession } from '@main/services/scoring';
import { getSessionSummary } from '@main/services/sessionService';
import { overviewStats } from '@main/services/analytics';
import { computeDtoFingerprint } from '@main/services/fingerprint';
import {
  isDeletedQuestion,
  readDeletedQuestionKeys,
  rememberDeletedQuestions
} from '@main/services/deletedQuestionsService';
import { rebuildLatestOutcomes } from '@main/services/latestOutcome';

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-p2-'));
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'p2.db');
});

afterAll(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  rmSync(tmpDir, { recursive: true, force: true });
});

function insertQuestion(
  ctx: DbContext,
  id: string,
  module: string,
  type = 'single_choice',
  stem = `题目 ${id}`
): void {
  const now = Date.now();
  ctx.raw
    .prepare(
      `INSERT INTO questions (
         id, type, stem, options, correct_answer, explanation, module, sub_module,
         difficulty, source, year, fingerprint, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      type,
      stem,
      JSON.stringify({ A: '甲', B: '乙', C: '丙', D: '丁' }),
      JSON.stringify(['A']),
      '解析',
      module,
      '子模块',
      3,
      'P2 测试卷',
      2026,
      `fp-${id}`,
      now,
      now
    );
}

function insertSession(
  ctx: DbContext,
  id: string,
  questionIds: string[],
  cached = { answered: questionIds.length, correct: questionIds.length }
): void {
  const now = Date.now();
  ctx.raw
    .prepare(
      `INSERT INTO practice_sessions (
         id, mode, title, paper_config, question_ids, started_at, finished_at,
         total_questions, answered_count, correct_count, total_time_seconds
       ) VALUES (?, 'sequential', ?, NULL, ?, ?, ?, ?, ?, ?, 0)`
    )
    .run(
      id,
      `P2 会话 ${id}`,
      JSON.stringify(questionIds),
      now,
      now,
      questionIds.length,
      cached.answered,
      cached.correct
    );
}

function insertAnswer(
  ctx: DbContext,
  sessionId: string,
  questionId: string,
  isCorrect: 0 | 1 | null
): void {
  ctx.raw
    .prepare(
      `INSERT INTO answer_records (id, session_id, question_id, user_answer, is_correct, answered_at, graded_at)
       VALUES (?, ?, ?, 'A', ?, ?, ?)`
    )
    .run(`ar-${sessionId}-${questionId}`, sessionId, questionId, isCorrect, Date.now(), isCorrect === null ? null : Date.now());
}

describe('P2 批次 1 回归', () => {
  it('P2-4 rawTotal 记录未归一化原始合计；P2-3 混合口径标记 mixed', () => {
    const ctx = getDb();
    insertQuestion(ctx, 'mw-v', 'verbal');
    insertQuestion(ctx, 'mw-q', 'quantitative');
    insertSession(ctx, 'sess-mw', ['mw-v', 'mw-q']);
    insertAnswer(ctx, 'sess-mw', 'mw-v', 1);
    const score = scoreSession(ctx, 'sess-mw');
    expect(score?.method).toBe('module_weights');
    expect(score?.rawMax).toBe(100);
    expect(score?.rawEarned).toBe(44.4);
    expect(score?.rawTotal).toBe(1.8);

    insertQuestion(ctx, 'mw-sl', 'shenlun_summary', 'essay', '概括题（10分）');
    insertSession(ctx, 'sess-mix', ['mw-v', 'mw-sl']);
    insertAnswer(ctx, 'sess-mix', 'mw-v', 1);
    const mixed = scoreSession(ctx, 'sess-mix');
    expect(mixed?.method).toBe('mixed');
    expect(mixed?.rawTotal).toBeCloseTo(10.8, 5);
    expect(mixed?.explanation).toContain('混合计分口径');
    expect(mixed?.percent).toBe(100);
  });

  it('P2-2 getSessionSummary 返回实时计数而非缓存列', () => {
    const ctx = getDb();
    insertQuestion(ctx, 'live-1', 'verbal');
    insertSession(ctx, 'sess-live', ['live-1'], { answered: 999, correct: 888 });
    insertAnswer(ctx, 'sess-live', 'live-1', 1);
    const summary = getSessionSummary(ctx, 'sess-live');
    expect(summary.answeredCount).toBe(1);
    expect(summary.correctCount).toBe(1);
    expect(summary.judgedCount).toBe(1);
  });

  it('P2-1 首页 wrongCount 与错题变式池同口径（排除申论）', () => {
    const ctx = getDb();
    insertQuestion(ctx, 'wrong-xc', 'verbal');
    insertQuestion(ctx, 'wrong-sl', 'shenlun_summary');
    insertSession(ctx, 'sess-w', ['wrong-xc', 'wrong-sl']);
    insertAnswer(ctx, 'sess-w', 'wrong-xc', 0);
    insertAnswer(ctx, 'sess-w', 'wrong-sl', 0);
    rebuildLatestOutcomes(ctx);
    const stats = overviewStats(ctx);
    expect(stats.wrongCount).toBe(1);
  });

  it('P2-45 dedupeKey 形态校验：合法值原样使用，非法值回退题干指纹', () => {
    expect(computeDtoFingerprint({ stem: '同一题干', dedupeKey: 'stable-fingerprint' })).toBe(
      'stable-fingerprint'
    );
    const bad = computeDtoFingerprint({ stem: '同一题干', dedupeKey: 'bad key with space' });
    expect(bad).not.toBe('bad key with space');
    expect(bad).toMatch(/^[0-9a-f]{64}$/);
  });

  it('P2-46 墓碑同时写 ext/fp 两种键；P2-47 损坏 JSON 有告警并回退空集', () => {
    const ctx = getDb();
    rememberDeletedQuestions(ctx, [{ externalId: 'ext-1', fingerprint: 'fp-1' }]);
    const keys = readDeletedQuestionKeys(ctx);
    expect(keys.has('ext:ext-1')).toBe(true);
    expect(keys.has('fp:fp-1')).toBe(true);
    // 换 externalId（同指纹）或换指纹（同 externalId）都能命中墓碑
    expect(isDeletedQuestion(keys, 'ext-other', 'fp-1')).toBe(true);
    expect(isDeletedQuestion(keys, 'ext-1', 'fp-other')).toBe(true);

    ctx.raw
      .prepare('UPDATE app_kv SET value = ? WHERE key = ?')
      .run('{broken-json', 'questions.deleted');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(readDeletedQuestionKeys(ctx).size).toBe(0);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('P2-25 所有契约通道都有 handler（运行期核对）', async () => {
    const { missingHandlerChannels } = await import('@main/ipc/register');
    expect(missingHandlerChannels()).toEqual([]);
  });
});
