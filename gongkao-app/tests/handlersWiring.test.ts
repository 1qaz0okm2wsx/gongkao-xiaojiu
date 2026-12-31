/**
 * tests/handlersWiring.test.ts — F-1 接入的真实 handler 测试（真实 SQLite + mock 对话框）。
 *
 * 覆盖此前「后端已实现、渲染层零入口」的通道在 handler 层的真实行为：
 * - notes:export / notes:exportAll（写文件 / 取消 / 不存在 / 空库）
 * - tag:create（幂等创建并出现在 tag:list）
 * - drill:generate / drill:list / drill:get / drill:updateStatus / drill:delete / drill:start
 *   （含 status 'completed' 可达与空专题 start 报错）
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import JSZip from 'jszip';
import type { IpcMainInvokeEvent } from 'electron';
import type { QuestionImportDto } from '@shared/types';

const { showSaveDialogMock } = vi.hoisted(() => ({ showSaveDialogMock: vi.fn() }));

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => process.cwd(),
    getPath: () => ''
  },
  dialog: { showSaveDialog: showSaveDialogMock, showOpenDialog: vi.fn() },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b.toString()
  }
}));

import { closeDb, getDb } from '@main/db/client';
import { saveQuestion } from '@main/services/questionService';
import { saveNote } from '@main/services/notesService';
import { executeImport } from '@main/services/importer';
import { contentHandlers } from '@main/ipc/handlers/contentHandlers';
import { questionHandlers } from '@main/ipc/handlers/questionHandlers';
import { analyticsHandlers } from '@main/ipc/handlers/analyticsHandlers';
import type { SaveQuestionReq } from '@main/ipc/contract';

let tmpDir: string;
const event = {} as IpcMainInvokeEvent;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-handlers-wiring-'));
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'test.db');
  process.env['GONGKAO_PERSONAL_DATA_DIR'] = path.join(tmpDir, 'personal');
});

afterAll(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  delete process.env['GONGKAO_PERSONAL_DATA_DIR'];
  rmSync(tmpDir, { recursive: true, force: true });
});

function choiceReq(stem: string): SaveQuestionReq {
  return {
    id: undefined,
    stem,
    type: 'single_choice',
    options: { A: '甲', B: '乙', C: '丙', D: '丁' },
    correctAnswer: ['A'],
    explanation: '解析略',
    module: 'common_knowledge',
    subModule: '政治常识',
    difficulty: 3,
    source: '接线测试',
    year: 2025,
    cognitiveLevel: 'understand',
    material: null,
    groupId: null,
    tags: []
  };
}

describe('notes:export / notes:exportAll handler', () => {
  it('空库导出全部笔记给出明确错误', async () => {
    const exportAll = contentHandlers['notes:exportAll'];
    expect(exportAll).toBeDefined();
    await expect(exportAll!({}, event)).rejects.toThrow(/还没有笔记可导出/);
  });

  it('单篇导出：成功写 Markdown；取消返回 null 不写文件；不存在的 id 报错', async () => {
    const ctx = getDb();
    const saved = saveQuestion(ctx, choiceReq('F1 笔记导出测试题'));
    if (saved === 'duplicate') throw new Error('测试题意外重复');
    const noteId = saveNote(ctx, {
      targetType: 'question',
      targetId: saved.id,
      title: '笔记导出测试',
      contentMarkdown: '# 错因\n计算失误',
      contentJson: undefined
    });
    const exportOne = contentHandlers['notes:export'];
    expect(exportOne).toBeDefined();

    const outPath = path.join(tmpDir, 'single-note.md');
    showSaveDialogMock.mockResolvedValueOnce({ canceled: false, filePath: outPath });
    const ok = await exportOne!({ id: noteId }, event);
    expect(ok).toEqual({ savedPath: outPath });
    // P2-58：单篇导出与批量导出共用 noteToMarkdown（带 YAML front-matter）
    const exportedMd = readFileSync(outPath, 'utf8');
    expect(exportedMd).toContain('title: 笔记导出测试');
    expect(exportedMd).toContain('targetType: question');
    expect(exportedMd).toContain(`targetId: ${saved.id}`);
    expect(exportedMd.endsWith('\n# 错因\n计算失误')).toBe(true);

    const cancelledPath = path.join(tmpDir, 'cancelled-note.md');
    showSaveDialogMock.mockResolvedValueOnce({ canceled: true, filePath: undefined });
    const cancelled = await exportOne!({ id: noteId }, event);
    expect(cancelled).toEqual({ savedPath: null });
    expect(existsSync(cancelledPath)).toBe(false);

    await expect(exportOne!({ id: 'missing-note-id' }, event)).rejects.toThrow(/笔记不存在/);
  });

  it('批量导出：写出可解包的 Zip，count 等于笔记数；取消返回 savedPath=null', async () => {
    const exportAll = contentHandlers['notes:exportAll'];
    const zipPath = path.join(tmpDir, 'notes.zip');
    showSaveDialogMock.mockResolvedValueOnce({ canceled: false, filePath: zipPath });
    const res = await exportAll!({}, event);
    expect(res.savedPath).toBe(zipPath);
    expect(res.count).toBeGreaterThanOrEqual(1);
    const zip = await JSZip.loadAsync(readFileSync(zipPath));
    expect(Object.keys(zip.files).length).toBe(res.count);

    showSaveDialogMock.mockResolvedValueOnce({ canceled: true, filePath: undefined });
    const cancelled = await exportAll!({}, event);
    expect(cancelled).toEqual({ count: res.count, savedPath: null });
  });
});

describe('tag:create handler', () => {
  it('创建标签并出现在 tag:list；重复创建同名返回同一个标签', () => {
    const create = questionHandlers['tag:create'];
    const list = questionHandlers['tag:list'];
    expect(create).toBeDefined();
    expect(list).toBeDefined();
    const first = create!({ name: '资料分析', category: 'custom' }, event) as {
      tag: { id: string; name: string; category: string };
    };
    expect(first.tag.name).toBe('资料分析');
    expect(first.tag.category).toBe('custom');
    const second = create!({ name: '资料分析', category: 'custom' }, event) as {
      tag: { id: string; name: string; category: string };
    };
    expect(second.tag.id).toBe(first.tag.id);
    const tags = list!({}, event) as { tags: Array<{ id: string; name: string }> };
    expect(tags.tags.filter((tag) => tag.name === '资料分析')).toHaveLength(1);
  });
});

describe('drill:* handler（专题练习记录管理）', () => {
  function seedTopic(prefix: string, count: number): string[] {
    const ctx = getDb();
    const dtos: QuestionImportDto[] = Array.from({ length: count }, (_, i) => ({
      type: 'single_choice',
      stem: `${prefix} 第 ${i + 1} 题：关于言语理解的说法正确的是？`,
      options: { A: '选项甲', B: '选项乙', C: '选项丙', D: '选项丁' },
      correctAnswer: 'A',
      explanation: '解析略',
      module: 'verbal',
      subModule: '主旨概括',
      difficulty: 3,
      source: `接线测试-${prefix}`,
      year: 2025,
      externalId: `${prefix}-${i}`
    }));
    const summary = executeImport(ctx, dtos, 'skip', null, true, {
      sourceFile: `test:${prefix}`,
      format: 'json'
    });
    expect(summary.failed).toEqual([]);
    const rows = ctx.raw
      .prepare('SELECT id FROM questions WHERE external_id LIKE ? ORDER BY external_id')
      .all(`${prefix}-%`) as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  it('生成 → 列表 → 详情 → 标记完成 → 开始（in_progress）→ 删除 全链路', async () => {
    const questionIds = seedTopic('wire-drill', 12);
    const generate = analyticsHandlers['drill:generate'];
    const list = analyticsHandlers['drill:list'];
    const get = analyticsHandlers['drill:get'];
    const updateStatus = analyticsHandlers['drill:updateStatus'];
    const del = analyticsHandlers['drill:delete'];
    const start = analyticsHandlers['drill:start'];
    expect(generate && list && get && updateStatus && del && start).toBeDefined();

    const generated = await generate!(
      { targetModule: 'verbal', count: 10, useAi: false, answerScope: 'all' },
      event
    );
    const drill = generated.drill;
    expect(drill.generatedBy).toBe('rule');
    expect(drill.status).toBe('pending');
    expect(drill.questionIds).toHaveLength(10);
    expect(generated.warnings).toEqual([]);

    const listed = list!({}, event) as { drills: Array<{ id: string; status: string }> };
    expect(listed.drills.some((d) => d.id === drill.id)).toBe(true);

    const detail = get!({ id: drill.id }, event) as {
      drill: { id: string };
      questions: Array<{ id: string }>;
    };
    expect(detail.questions.map((q) => q.id)).toEqual(drill.questionIds);
    for (const question of detail.questions) {
      expect(questionIds).toContain(question.id);
    }

    updateStatus!({ id: drill.id, status: 'completed' }, event);
    const afterComplete = list!({}, event) as { drills: Array<{ id: string; status: string }> };
    // F-1 特别点名：'completed' 必须可达
    expect(afterComplete.drills.find((d) => d.id === drill.id)?.status).toBe('completed');

    const started = start!({ id: drill.id }, event) as { sessionId: string };
    expect(started.sessionId).not.toBe('');
    const afterStart = list!({}, event) as { drills: Array<{ id: string; status: string }> };
    expect(afterStart.drills.find((d) => d.id === drill.id)?.status).toBe('in_progress');
    const session = getDb().raw
      .prepare('SELECT mode, title FROM practice_sessions WHERE id = ?')
      .get(started.sessionId) as { mode: string; title: string } | undefined;
    expect(session).toEqual({ mode: 'special_drill', title: drill.title });

    del!({ id: drill.id }, event);
    const afterDelete = list!({}, event) as { drills: Array<{ id: string }> };
    expect(afterDelete.drills.some((d) => d.id === drill.id)).toBe(false);
  });

  it('专题题库为空的模块生成 0 题专题并给出 warning；对该专题 start 明确报错', async () => {
    const generate = analyticsHandlers['drill:generate'];
    const start = analyticsHandlers['drill:start'];
    const generated = await generate!(
      { targetModule: 'political_theory', count: 10, useAi: false, answerScope: 'all' },
      event
    );
    expect(generated.drill.questionIds).toEqual([]);
    expect(generated.warnings.some((w) => w.includes('模块题库仅有 0 题'))).toBe(true);
    expect(() => start!({ id: generated.drill.id }, event)).toThrow(/该专题练习没有题目/);
  });
});
