/**
 * tests/roundTripAudit.test.ts — 读写往返审计（真实 SQLite）。
 *
 * 背景：连续几轮发现了同一类 P0——**写入与读取的序列化形态不一致**，
 * 导致功能静默失效（举两个真实例子）：
 *   - 材料高亮：save 写 `{highlights:[...]}`，get 按裸数组校验 → 永远读不出；
 *   - 错题池：「仅浏览」记录顶掉真错题状态 → 重看一遍就丢错题。
 * 这类 bug 没有任何报错，只有「保存后能否原样读回」的断言能抓到。
 *
 * 本测试对每个有 save/get 配对的领域做一次严格往返：
 * 写入 → 读回 → 逐字段比对，任何字段丢失/变形都失败。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SaveQuestionReq } from '@main/ipc/contract';

vi.mock('electron', () => ({}));

import { closeDb, getDb } from '@main/db/client';
import { getQuestionDetail, saveQuestion } from '@main/services/questionService';
import { getSession, saveAnswer, startSession } from '@main/services/sessionService';
import {
  getHighlights,
  getDraft,
  listDraftMetas,
  saveDraft,
  saveHighlights
} from '@main/services/essayService';
import { getNote, saveNote } from '@main/services/notesService';
import { getStudyGoal, saveStudyGoal } from '@main/services/goalService';
import { getDrill, generateDrill } from '@main/services/drillService';
import { listImportBatches } from '@main/services/importer';

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-rt-'));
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

function qreq(overrides: Partial<SaveQuestionReq> & { stem: string }): SaveQuestionReq {
  return {
    id: undefined,
    type: 'single_choice',
    options: { A: '甲', B: '乙', C: '丙', D: '丁' },
    correctAnswer: ['A'],
    explanation: '解析文本',
    module: 'verbal',
    subModule: '逻辑填空',
    difficulty: 3,
    source: '往返测试',
    year: 2025,
    cognitiveLevel: 'understand',
    material: null,
    groupId: null,
    tags: [],
    ...overrides
  };
}

describe('读写往返审计：题干与题目全字段', () => {
  it('题目保存后详情返回的每个字段都与写入一致', () => {
    const ctx = getDb();
    const material = '【共享材料】某市 2024 年经济运行情况。';
    const req = qreq({
      stem: '往返审计：题目全字段校验',
      options: { A: '选项甲内容', B: '选项乙内容', C: '选项丙内容', D: '选项丁内容' },
      correctAnswer: ['B'],
      explanation: '**加粗解析**，含 Markdown。',
      module: 'data_analysis',
      subModule: '增长率',
      difficulty: 4,
      source: '2024 国考行测',
      year: 2024,
      cognitiveLevel: 'analyze',
      material,
      groupId: 'rt-group',
      tags: ['资料分析', '高频考点']
    });
    const id = mustSave(saveQuestion(ctx, req));

    const detail = getQuestionDetail(ctx, id);
    expect(detail).not.toBeNull();
    const q = detail?.question;
    expect(q?.stem).toBe(req.stem);
    expect(q?.type).toBe(req.type);
    expect(q?.options).toEqual(req.options);
    expect(q?.correctAnswer).toEqual(req.correctAnswer);
    expect(q?.explanation).toBe(req.explanation);
    expect(q?.module).toBe(req.module);
    expect(q?.subModule).toBe(req.subModule);
    expect(q?.difficulty).toBe(req.difficulty);
    expect(q?.source).toBe(req.source);
    expect(q?.year).toBe(req.year);
    expect(q?.cognitiveLevel).toBe(req.cognitiveLevel);
    expect(q?.material).toBe(material); // 材料必须能原样读回
    expect(q?.groupId).toBe('rt-group');
    expect(q?.tags.sort()).toEqual(['资料分析', '高频考点'].sort());
  });
});

describe('读写往返审计：笔记', () => {
  it('笔记标题/Markdown/JSON 原样读回', () => {
    const ctx = getDb();
    const content = '# 标题\n\n- 列表项\n- 第二项\n\n**重点**：`代码`';
    const contentJson = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph' }] });
    const id = saveNote(ctx, {
      targetType: 'free',
      title: '往返测试笔记',
      contentMarkdown: content,
      contentJson
    });

    const note = getNote(ctx, id);
    expect(note).not.toBeNull();
    expect(note?.title).toBe('往返测试笔记');
    expect(note?.contentMarkdown).toBe(content);
    expect(note?.contentJson).toBe(contentJson);
    expect(note?.targetType).toBe('free');
  });
});

describe('读写往返审计：申论草稿', () => {
  it('草稿内容与自评分读回一致，版本列表含该草稿', () => {
    const ctx = getDb();
    const qid = mustSave(saveQuestion(ctx, qreq({ stem: '往返审计：申论题', type: 'essay', options: null, correctAnswer: '参考' })));
    const draftContent = '申论作答正文，含\n换行与标点。';
    const draftId = saveDraft(ctx, qid, draftContent, 78);

    const draft = getDraft(ctx, draftId);
    expect(draft).not.toBeNull();
    expect(draft?.draftContent).toBe(draftContent);
    expect(draft?.selfAssessmentScore).toBe(78);
    expect(draft?.questionId).toBe(qid);

    const metas = listDraftMetas(ctx, qid);
    const meta = metas.find((m) => m.id === draftId);
    expect(meta).toBeDefined();
    expect(meta?.contentLength).toBe(draftContent.length);
    expect(meta?.selfAssessmentScore).toBe(78);
  });
});

describe('读写往返审计：材料高亮（曾整段失效的领域）', () => {
  it('高亮保存后必须能原样读回（含多段与边界值）', () => {
    const ctx = getDb();
    const qid = mustSave(saveQuestion(ctx, qreq({ stem: '往返审计：高亮题', material: '材料文本' })));
    const ranges = [
      { paragraphIndex: 0, start: 0, end: 5 },
      { paragraphIndex: 0, start: 8, end: 12 },
      { paragraphIndex: 2, start: 1, end: 3 }
    ];
    saveHighlights(ctx, qid, ranges);
    expect(getHighlights(ctx, qid)).toEqual(ranges);
  });

  it('空高亮保存后读回为空数组（而不是崩溃或旧值残留）', () => {
    const ctx = getDb();
    const qid = mustSave(saveQuestion(ctx, qreq({ stem: '往返审计：清空高亮题', material: '材料' })));
    saveHighlights(ctx, qid, [{ paragraphIndex: 0, start: 0, end: 4 }]);
    expect(getHighlights(ctx, qid)).toHaveLength(1);
    saveHighlights(ctx, qid, []);
    expect(getHighlights(ctx, qid)).toEqual([]);
  });
});

describe('读写往返审计：学习目标', () => {
  it('目标总分/模块目标/考试日期读回一致', () => {
    const ctx = getDb();
    const examDate = 1893456000000; // 2030-01-01
    saveStudyGoal(ctx, {
      targetScore: 82,
      moduleTargets: { verbal: 0.85, data_analysis: 0.9 },
      examDate
    });
    const goal = getStudyGoal(ctx);
    expect(goal.targetScore).toBe(82);
    expect(goal.moduleTargets['verbal']).toBe(0.85);
    expect(goal.moduleTargets['data_analysis']).toBe(0.9);
    expect(goal.examDate).toBe(examDate);
  });
});

describe('读写往返审计：AI 配置', () => {
  it('服务商/BaseURL/模型名读回一致；密钥只体现为 hasKey', async () => {
    const { getAiConfigView, saveAiConfig } = await import('@main/services/aiService');
    const ctx = getDb();
    saveAiConfig(ctx, {
      provider: 'deepseek',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      apiKey: 'sk-roundtrip-test-key'
    });
    const view = getAiConfigView(ctx);
    expect(view.provider).toBe('deepseek');
    expect(view.baseUrl).toBe('https://api.deepseek.com');
    expect(view.model).toBe('deepseek-chat');
    expect(view.hasKey).toBe(true);
    // 视图里绝不能出现明文密钥
    expect(JSON.stringify(view)).not.toContain('sk-roundtrip-test-key');
  });
});

describe('读写往返审计：作答记录', () => {
  it('逐题作答的所有字段（答案/判分/用时/标记/错因）读回一致', () => {
    const ctx = getDb();
    const qid = mustSave(saveQuestion(ctx, qreq({ stem: '往返审计：作答字段题', correctAnswer: ['C'] })));
    const s = startSession(ctx, { mode: 'sequential', title: '往返卷', questionIds: [qid] });

    saveAnswer(ctx, {
      sessionId: s.sessionId,
      questionId: qid,
      userAnswer: 'B',
      timeSpentSeconds: 47,
      markedUncertain: true,
      markedFavorite: true,
      errorReasonTag: '计算错误'
    });

    const session = getSession(ctx, s.sessionId);
    expect(session).not.toBeNull();
    const rec = session?.records.find((r) => r.questionId === qid);
    expect(rec).toBeDefined();
    expect(rec?.userAnswer).toBe('B');
    expect(rec?.isCorrect).toBe(false); // C 才是正确答案
    expect(rec?.timeSpentSeconds).toBe(47);
    expect(rec?.markedUncertain).toBe(true);
    expect(rec?.markedFavorite).toBe(true);
    expect(rec?.errorReasonTag).toBe('计算错误');
  });

  it('多选答案数组形态读回一致（不丢项、不串类型）', () => {
    const ctx = getDb();
    const qid = mustSave(
      saveQuestion(ctx, qreq({ stem: '往返审计：多选数组题', type: 'multiple_choice', correctAnswer: ['A', 'C'] }))
    );
    const s = startSession(ctx, { mode: 'sequential', title: '多选卷', questionIds: [qid] });
    saveAnswer(ctx, {
      sessionId: s.sessionId,
      questionId: qid,
      userAnswer: ['A', 'C'],
      timeSpentSeconds: 30,
      markedUncertain: false,
      markedFavorite: false
    });
    const rec = getSession(ctx, s.sessionId)?.records.find((r) => r.questionId === qid);
    expect(rec?.isCorrect).toBe(true);
    expect(rec?.userAnswer).toEqual(['A', 'C']);
  });
});

describe('读写往返审计：专题练习', () => {
  it('专题题目顺序与元信息读回一致', () => {
    const ctx = getDb();
    // 清理可能存在的历史专题，保证本次生成的专题可被唯一识别
    ctx.raw.prepare('DELETE FROM special_drills').run();
    mustSave(saveQuestion(ctx, qreq({ stem: '往返专题题1' })));
    mustSave(saveQuestion(ctx, qreq({ stem: '往返专题题2' })));
    mustSave(saveQuestion(ctx, qreq({ stem: '往返专题题3' })));

    const { drill } = generateDrill(ctx, { targetModule: 'verbal', count: 3, useAi: false });
    // 题库里 verbal 题可能多于 3 道（同一库内多个用例累积），
    // 这里只断言「生成的专题非空」以及「读回与写入完全一致」，不锁定绝对条数。
    expect(drill.questionIds.length).toBeGreaterThan(0);

    const found = getDrill(ctx, drill.id);
    expect(found).not.toBeNull();
    expect(found?.drill.title).toBe(drill.title);
    expect(found?.questionIds).toEqual(drill.questionIds); // 顺序与内容完全一致
    expect(found?.drill.targetModule).toBe('verbal');
  });
});

describe('读写往返审计：导入批次', () => {
  it('批次记录可读回且题量与题目数一致', async () => {
    const ctx = getDb();
    const { executeImport } = await import('@main/services/importer');
    const summary = executeImport(
      ctx,
      [
        { type: 'single_choice', stem: '往返批次题1', options: { A: '甲', B: '乙' }, correctAnswer: 'A', module: 'verbal' },
        { type: 'single_choice', stem: '往返批次题2', options: { A: '甲', B: '乙' }, correctAnswer: 'A', module: 'verbal' }
      ],
      'skip',
      null,
      true,
      { sourceFile: '往返批次.json', format: 'json' }
    );
    expect(summary.imported).toBe(2);

    const batches = listImportBatches(ctx, 5);
    const latest = batches[0];
    expect(latest).toBeDefined();
    expect(latest?.sourceFile).toBe('往返批次.json');
    expect(latest?.totalRows).toBe(2);
    expect(latest?.imported).toBe(2);
    expect(latest?.questionCount).toBe(2);
  });
});
