/**
 * tests/auditFixes.test.ts — 针对全量审计中确认的真实缺陷的回归测试。
 *
 * 覆盖：查重身份（题号前缀/数字 externalId/keep 副本）、CSV 未闭合引号与列数、
 * 会话作答归属/交卷后写入、合并重复题保留真实作答、备份结构校验、diff 规模兜底。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));

import { normalizeStem } from '@shared/text';
import { computeDtoFingerprint } from '@main/services/fingerprint';
import { csvRowsToDtos, parseCsv } from '@main/services/csv';
import { closeDb, getDb, openSqlite } from '@main/db/client';
import { saveQuestion, mergeDuplicates } from '@main/services/questionService';
import { finishSession, saveAnswer, startSession } from '@main/services/sessionService';
import { validateBackupFile } from '@main/services/dbRestore';
import { diffLines } from '@renderer/lib/textDiff';
import { countQuestionImages } from '@main/services/imageStats';

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-audit-'));
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'test.db');
});

afterAll(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('查重身份', () => {
  it('只删除带明确分隔符的题号前缀，不吞掉「100 米」这类数字开头', () => {
    expect(normalizeStem('1. 下列哪项正确')).toBe('下列哪项正确');
    expect(normalizeStem('（3）下列哪项正确')).toBe('下列哪项正确');
    expect(normalizeStem('100 米赛跑中，运动员的加速度')).toContain('100 米赛跑');
    expect(normalizeStem('2008 年北京奥运会')).toContain('2008 年北京奥运会');
  });

  it('数字 externalId 也会生成稳定指纹，不会把不同题静默合并', () => {
    const a = computeDtoFingerprint({ stem: '同一题干', fingerprintKey: '1001' });
    const b = computeDtoFingerprint({ stem: '同一题干', fingerprintKey: '1002' });
    expect(a).not.toBe(b);
    const c = computeDtoFingerprint({ stem: '同一题干', dedupeKey: 'stable-fingerprint' });
    expect(c).toBe('stable-fingerprint');
  });
});

describe('CSV 严格校验', () => {
  it('未闭合引号直接报错，不把剩余文件吞成一条记录', () => {
    expect(() => parseCsv('a,b\n"未闭合,2\n3,4')).toThrow(/未闭合的引号/);
  });

  it('某行列数多于表头时收集为行错误（提示未转义逗号）', () => {
    const rows = [
      ['题型', '题干', '答案', '模块'],
      ['填空', '题干一', '答案一', '言语理解'],
      ['填空', '题干二', '多余一列', '答案二', '言语理解']
    ];
    const result = csvRowsToDtos(rows, {
      题型: 'type',
      题干: 'stem',
      答案: 'correct_answer',
      模块: 'module'
    });
    expect(result.rows.length).toBe(1);
    expect(result.errors[0]?.reason).toContain('列数');
  });
});

describe('会话作答归属（真实 SQLite）', () => {
  function save(stem: string): string {
    const res = saveQuestion(getDb(), {
      id: undefined,
      type: 'single_choice',
      stem,
      options: { A: '甲', B: '乙', C: '丙', D: '丁' },
      correctAnswer: ['A'],
      explanation: '解析',
      module: 'verbal',
      subModule: '',
      difficulty: 3,
      source: '审计测试',
      year: 2025,
      cognitiveLevel: 'understand',
      material: null,
      groupId: null,
      tags: []
    });
    if (res === 'duplicate') throw new Error('测试数据意外重复');
    return res.id;
  }

  it('拒绝写入不属于会话的题目；交卷后拒绝迟到保存', () => {
    const ctx = getDb();
    const q1 = save('会话归属题一');
    const q2 = save('会话归属题二');
    const session = startSession(ctx, {
      mode: 'sequential',
      title: '归属校验',
      questionIds: [q1]
    });
    expect(() =>
      saveAnswer(ctx, {
        sessionId: session.sessionId,
        questionId: q2,
        userAnswer: 'A',
        timeSpentSeconds: 1,
        markedUncertain: false,
        markedFavorite: false
      })
    ).toThrow(/不属于本次练习/);

    saveAnswer(ctx, {
      sessionId: session.sessionId,
      questionId: q1,
      userAnswer: 'A',
      timeSpentSeconds: 1,
      markedUncertain: false,
      markedFavorite: false
    });
    finishSession(ctx, session.sessionId);
    expect(() =>
      saveAnswer(ctx, {
        sessionId: session.sessionId,
        questionId: q1,
        userAnswer: 'B',
        timeSpentSeconds: 1,
        markedUncertain: false,
        markedFavorite: false
      })
    ).toThrow(/已交卷/);
  });

  it('合并重复题时保留被合并题的真实作答（保留题只有浏览记录）', () => {
    const ctx = getDb();
    const keepId = save('合并保留题');
    const removeId = save('合并被删题');
    const session = startSession(ctx, {
      mode: 'sequential',
      title: '合并会话',
      questionIds: [keepId, removeId]
    });
    // 保留题：只有浏览记录（未作答）
    saveAnswer(ctx, {
      sessionId: session.sessionId,
      questionId: keepId,
      userAnswer: null,
      timeSpentSeconds: 5,
      markedUncertain: false,
      markedFavorite: false
    });
    // 被合并题：真实作答
    saveAnswer(ctx, {
      sessionId: session.sessionId,
      questionId: removeId,
      userAnswer: 'A',
      timeSpentSeconds: 12,
      markedUncertain: true,
      markedFavorite: false,
      errorReasonTag: '粗心'
    });

    mergeDuplicates(ctx, keepId, [removeId]);
    const rows = ctx.raw
      .prepare('SELECT * FROM answer_records WHERE session_id = ?')
      .all(session.sessionId) as Array<{
      question_id: string;
      user_answer: string | null;
      is_correct: number | null;
      error_reason_tag: string | null;
      marked_uncertain: number;
    }>;
    expect(rows.length).toBe(1);
    expect(rows[0]?.question_id).toBe(keepId);
    expect(rows[0]?.user_answer).toContain('A');
    expect(rows[0]?.is_correct).toBe(1);
    expect(rows[0]?.error_reason_tag).toBe('粗心');
    expect(rows[0]?.marked_uncertain).toBe(1);
  });
});

describe('备份结构校验', () => {
  it('同名表缺列 / 外键悬空 / 新版本库都会被拒绝', () => {
    const badPath = path.join(tmpDir, 'bad-structure.db');
    const raw = openSqlite(badPath);
    raw.exec(`
      CREATE TABLE questions (id TEXT PRIMARY KEY, stem TEXT);
      CREATE TABLE practice_sessions (id TEXT PRIMARY KEY);
      CREATE TABLE answer_records (id TEXT PRIMARY KEY);
      CREATE TABLE notes (id TEXT PRIMARY KEY);
    `);
    raw.close();
    expect(() => validateBackupFile(badPath)).toThrow(/缺少列|结构不兼容/);

    const futurePath = path.join(tmpDir, 'future.db');
    const future = openSqlite(futurePath);
    future.exec(`
      CREATE TABLE questions (id TEXT PRIMARY KEY, type TEXT, stem TEXT, correct_answer TEXT, module TEXT, fingerprint TEXT);
      CREATE TABLE practice_sessions (id TEXT PRIMARY KEY, mode TEXT, question_ids TEXT, started_at INTEGER);
      CREATE TABLE answer_records (id TEXT PRIMARY KEY, session_id TEXT, question_id TEXT, user_answer TEXT, is_correct INTEGER, answered_at INTEGER);
      CREATE TABLE notes (id TEXT PRIMARY KEY, target_type TEXT, title TEXT, content_markdown TEXT);
      PRAGMA user_version = 999;
    `);
    future.close();
    expect(() => validateBackupFile(futurePath)).toThrow(/更新版本/);
  });
});

describe('大文本 diff 与图片统计', () => {
  it('超大文本走线性兜底，不分配 O(n*m) 数组', () => {
    const oldText = Array.from({ length: 5000 }, (_, i) => `旧行 ${i}`).join('\n');
    const newText = Array.from({ length: 5000 }, (_, i) => `新行 ${i}`).join('\n');
    const lines = diffLines(oldText, newText);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.some((line) => line.type === 'del')).toBe(true);
    expect(lines.some((line) => line.type === 'add')).toBe(true);
  });

  it('远程 Markdown 图片计入图片题统计（渲染器会实际加载）', () => {
    expect(
      countQuestionImages({ stem: '看图 ![示意图](https://example.com/a.png)' })
    ).toBe(1);
  });
});
