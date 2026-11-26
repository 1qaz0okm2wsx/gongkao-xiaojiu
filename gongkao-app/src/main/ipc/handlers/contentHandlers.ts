/**
 * ipc/handlers/contentHandlers.ts — AI / 笔记 / 申论 handler（提示词 7/8）。
 * 所有 AI 请求都是 async：失败时优雅降级为 ok=false + 原因，绝不抛出未处理异常。
 */
import type { IpcMainInvokeEvent } from 'electron';
import { dialog } from 'electron';
import { writeFileSync } from 'node:fs';
import type { IpcContract } from '../contract';
import { aiAnalyses } from '@main/db/schema';
import { getDb } from '@main/db/client';
import { diagnose, explainQuestion, getAiConfigView, saveAiConfig } from '@main/services/aiService';
import { errorDistribution, moduleSummary } from '@main/services/analytics';
import { listSessions } from '@main/services/sessionService';
import { deleteNotes, getNote, listNotes, saveNote, buildNotesZipBuffer, listAllNotes } from '@main/services/notesService';
import {
  evaluateDraft,
  getDraft,
  getHighlights,
  listDraftMetas,
  saveDraft,
  saveHighlights
} from '@main/services/essayService';
import { getQuestionDetail } from '@main/services/questionService';

type Handler<K extends keyof IpcContract> = (
  payload: IpcContract[K]['req'],
  event: IpcMainInvokeEvent
) => Promise<IpcContract[K]['res']> | IpcContract[K]['res'];

export const contentHandlers: Partial<{
  [K in keyof IpcContract]: Handler<K>;
}> = {
  /* ============================== AI ============================== */

  'ai:getConfig': () => {
    return { config: getAiConfigView(getDb()) };
  },

  'ai:setConfig': (payload) => {
    saveAiConfig(getDb(), payload);
    return { ok: true };
  },

  'ai:diagnose': async (payload) => {
    const ctx = getDb();
    const summaries = moduleSummary(ctx, payload.days);
    const errors = errorDistribution(ctx, payload.days);
    const sessions = listSessions(ctx, 1, 10).items;
    return diagnose(ctx, summaries, errors, sessions);
  },

  'ai:explainQuestion': async (payload) => {
    const ctx = getDb();
    const detail = getQuestionDetail(ctx, payload.questionId);
    if (detail === null) throw new Error(`题目不存在: ${payload.questionId}`);
    return explainQuestion(ctx, detail.question, payload.userAnswer, payload.isCorrect);
  },

  'ai:analysisHistory': (payload) => {
    const ctx = getDb();
    const rows = ctx.orm.select().from(aiAnalyses).all();
    const sorted = rows.sort((a, b) => b.createdAt - a.createdAt);
    const start = (payload.page - 1) * payload.pageSize;
    const items = sorted.slice(start, start + payload.pageSize).map((r) => ({
      id: r.id,
      scope: r.scope,
      outputMarkdown: r.outputMarkdown,
      modelUsed: r.modelUsed,
      createdAt: r.createdAt
    }));
    return { items, total: sorted.length, page: payload.page, pageSize: payload.pageSize };
  },

  /* ============================== 笔记 ============================== */

  'notes:list': (payload) => {
    return listNotes(getDb(), payload);
  },

  'notes:get': (payload) => {
    const note = getNote(getDb(), payload.id);
    if (note === null) throw new Error(`笔记不存在: ${payload.id}`);
    return { note };
  },

  'notes:save': (payload) => {
    return { id: saveNote(getDb(), payload) };
  },

  'notes:delete': (payload) => {
    return { deleted: deleteNotes(getDb(), payload.ids) };
  },

  'notes:export': async (payload) => {
    const note = getNote(getDb(), payload.id);
    if (note === null) throw new Error(`笔记不存在: ${payload.id}`);
    const result = await dialog.showSaveDialog({
      title: '导出笔记为 Markdown',
      defaultPath: `${note.title.length > 0 ? note.title : '笔记'}.md`,
      filters: [{ name: 'Markdown', extensions: ['md'] }]
    });
    const filePath = result.filePath;
    if (result.canceled || filePath === undefined) {
      return { savedPath: null };
    }
    writeFileSync(filePath, note.contentMarkdown, 'utf-8');
    return { savedPath: filePath };
  },

  'notes:exportAll': async () => {
    const all = listAllNotes(getDb());
    if (all.length === 0) throw new Error('还没有笔记可导出');
    const buffer = await buildNotesZipBuffer(all);
    const result = await dialog.showSaveDialog({
      title: '批量导出笔记为 Zip',
      defaultPath: `笔记导出-${new Date().toISOString().slice(0, 10)}.zip`,
      filters: [{ name: 'Zip', extensions: ['zip'] }]
    });
    if (result.canceled || result.filePath === undefined) {
      return { count: all.length, savedPath: null };
    }
    writeFileSync(result.filePath, buffer);
    return { count: all.length, savedPath: result.filePath };
  },

  /* ============================== 申论 ============================== */

  'essay:saveDraft': (payload) => {
    return {
      draftId: saveDraft(
        getDb(),
        payload.questionId,
        payload.draftContent,
        payload.selfAssessmentScore
      )
    };
  },

  'essay:listDrafts': (payload) => {
    return { drafts: listDraftMetas(getDb(), payload.questionId) };
  },

  'essay:getDraft': (payload) => {
    const draft = getDraft(getDb(), payload.id);
    if (draft === null) throw new Error(`草稿不存在: ${payload.id}`);
    return { draft };
  },

  'essay:evaluate': async (payload) => {
    return evaluateDraft(getDb(), payload.id);
  },

  'essay:getHighlights': (payload) => {
    return { highlights: getHighlights(getDb(), payload.questionId) };
  },

  'essay:saveHighlights': (payload) => {
    saveHighlights(getDb(), payload.questionId, payload.highlights);
    return { ok: true };
  }
};
