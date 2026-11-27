/**
 * tests/groupMaterial.test.ts — 题组材料一致性（真实 SQLite）。
 *
 * 背景：材料当前存在 questions.material（每题一份冗余），存在真实的数据不一致风险：
 * 在编辑器里改题组中某一题的材料，同组其他题仍显示旧材料，用户看到的题组被割裂。
 * 本测试锁定「保存时材料自动同步到同组全部题目」的行为。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SaveQuestionReq } from '@main/ipc/contract';

vi.mock('electron', () => ({}));

import { closeDb, getDb } from '@main/db/client';
import { deleteQuestions, groupInfo, saveQuestion, syncGroupMaterial } from '@main/services/questionService';

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-group-'));
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'test.db');
});

afterAll(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  rmSync(tmpDir, { recursive: true, force: true });
});

function mustSave(res: { id: string } | 'duplicate'): string {
  if (res === 'duplicate') throw new Error('测试数据意外命中查重');
  return res.id;
}

function req(overrides: Partial<SaveQuestionReq> & { stem: string }): SaveQuestionReq {
  return {
    id: undefined,
    type: 'single_choice',
    options: { A: '甲', B: '乙', C: '丙', D: '丁' },
    correctAnswer: ['A'],
    explanation: '解析略',
    module: 'data_analysis',
    subModule: '增长率',
    difficulty: 3,
    source: '题组测试',
    year: 2025,
    cognitiveLevel: 'understand',
    material: null,
    groupId: null,
    tags: [],
    ...overrides
  };
}

function materialOf(ctx: ReturnType<typeof getDb>, qid: string): string | null {
  const row = ctx.raw
    .prepare('SELECT material FROM questions WHERE id = ?')
    .get(qid) as { material: string | null } | undefined;
  return row?.material ?? null;
}

describe('题组材料一致性（真实 SQLite）', () => {
  it('编辑题组中一题的材料 → 同组其他题材料同步更新', () => {
    const ctx = getDb();
    const gid = 'group-001';
    const oldMaterial = '【材料】2024 年某市 GDP 增长 6.5%……';
    const newMaterial = '【材料·修订】2024 年某市 GDP 增长 7.2%……（勘误）';

    // 同组三题，初始材料一致
    const q1 = mustSave(saveQuestion(ctx, req({ stem: '题组题一', groupId: gid, material: oldMaterial })));
    const q2 = mustSave(saveQuestion(ctx, req({ stem: '题组题二', groupId: gid, material: oldMaterial })));
    const q3 = mustSave(saveQuestion(ctx, req({ stem: '题组题三', groupId: gid, material: oldMaterial })));
    expect([q1, q2, q3].map((q) => materialOf(ctx, q))).toEqual([oldMaterial, oldMaterial, oldMaterial]);

    // 只编辑 q1 的材料（模拟编辑器修改题组材料）
    const saved = saveQuestion(ctx, req({ id: q1, stem: '题组题一', groupId: gid, material: newMaterial }));
    expect(saved).not.toBe('duplicate');

    // 三题材料全部变成新材料——不再出现「同组不同材料」的割裂
    expect(materialOf(ctx, q1)).toBe(newMaterial);
    expect(materialOf(ctx, q2)).toBe(newMaterial);
    expect(materialOf(ctx, q3)).toBe(newMaterial);

    deleteQuestions(ctx, [q1, q2, q3]);
  });

  it('非题组题目（groupId 为空）的材料修改不波及其他题', () => {
    const ctx = getDb();
    const a = mustSave(saveQuestion(ctx, req({ stem: '独立材料题A', material: '材料A' })));
    const b = mustSave(saveQuestion(ctx, req({ stem: '独立材料题B', material: '材料B' })));

    saveQuestion(ctx, req({ id: a, stem: '独立材料题A', material: '材料A（已改）' }));

    expect(materialOf(ctx, a)).toBe('材料A（已改）');
    expect(materialOf(ctx, b)).toBe('材料B'); // 未受影响

    deleteQuestions(ctx, [a, b]);
  });

  it('材料未变化时不触发同组写放大', () => {
    const ctx = getDb();
    const gid = 'group-002';
    const mat = '共享材料';
    const q1 = mustSave(saveQuestion(ctx, req({ stem: '题组二题一', groupId: gid, material: mat })));
    const q2 = mustSave(saveQuestion(ctx, req({ stem: '题组二题二', groupId: gid, material: mat })));

    // 记录当前 updatedAt，确认未变化的保存不会刷新同组其他题的时间戳
    const before = ctx.raw.prepare('SELECT updated_at FROM questions WHERE id = ?').get(q2) as { updated_at: number };

    // 只改题干，材料保持一致
    saveQuestion(ctx, req({ id: q1, stem: '题组二题一（改题干）', groupId: gid, material: mat }));

    const after = ctx.raw.prepare('SELECT updated_at FROM questions WHERE id = ?').get(q2) as { updated_at: number };
    expect(after.updated_at).toBe(before.updated_at);

    deleteQuestions(ctx, [q1, q2]);
  });

  it('syncGroupMaterial 与 groupInfo 直接调用行为正确', () => {
    const ctx = getDb();
    const gid = 'group-003';
    const q1 = mustSave(saveQuestion(ctx, req({ stem: '题组三题一', groupId: gid, material: '旧材料' })));
    const q2 = mustSave(saveQuestion(ctx, req({ stem: '题组三题二', groupId: gid, material: '旧材料' })));

    // groupInfo 返回题组概况
    const info = groupInfo(ctx, gid);
    expect(info).not.toBeNull();
    expect(info?.questionCount).toBe(2);
    expect(info?.material).toBe('旧材料');

    // 批量同步
    const changed = syncGroupMaterial(ctx, gid, '批量新材料');
    expect(changed).toBe(2);
    expect(materialOf(ctx, q1)).toBe('批量新材料');
    expect(materialOf(ctx, q2)).toBe('批量新材料');

    // 空 groupId 保护
    expect(syncGroupMaterial(ctx, '', 'x')).toBe(0);
    expect(groupInfo(ctx, '')).toBeNull();

    deleteQuestions(ctx, [q1, q2]);
  });
});
