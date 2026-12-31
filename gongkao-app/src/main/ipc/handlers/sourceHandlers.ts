/**
 * ipc/handlers/sourceHandlers.ts — 地区源题库（历年试卷/题库/ 源 JSON）总览、导入、索引与回源修复。
 */
import type { IpcMainInvokeEvent } from 'electron';
import { dialog } from 'electron';
import type { IpcContract } from '../contract';
import type { SourceImportProgress } from '@shared/types';
import { getDb } from '@main/db/client';
import {
  auditQuestions,
  getSourceLibraryOverview,
  getSourceLibraryStats,
  importSourcePapers,
  refreshSourceIndexAsync,
  requestSourceImportCancel,
  setSourceRoot
} from '@main/services/sourceLibraryService';

type Handler<K extends keyof IpcContract> = (
  payload: IpcContract[K]['req'],
  event: IpcMainInvokeEvent
) => Promise<IpcContract[K]['res']> | IpcContract[K]['res'];

export const sourceHandlers: Partial<{
  [K in keyof IpcContract]: Handler<K>;
}> = {
  'source:library': () => {
    return getSourceLibraryOverview(getDb());
  },

  'source:stats': () => {
    return getSourceLibraryStats(getDb());
  },

  'source:setRoot': (payload) => {
    const ctx = getDb();
    setSourceRoot(ctx, payload.root);
    return getSourceLibraryOverview(ctx);
  },

  'source:pickRoot': async () => {
    const picked = await dialog.showOpenDialog({
      title: '选择题库源目录（题库 或 历年试卷/题库/行测，包含 catalog.json）',
      properties: ['openDirectory']
    });
    const root = picked.filePaths[0];
    const ctx = getDb();
    if (picked.canceled || root === undefined) return getSourceLibraryOverview(ctx);
    setSourceRoot(ctx, root);
    return getSourceLibraryOverview(ctx);
  },

  'source:refreshIndex': () => {
    // P2-12：完整建索引读 7,474 套源 JSON，用分片让出事件循环的异步版本，避免卡死主进程
    return refreshSourceIndexAsync(getDb());
  },

  'source:cancelImport': () => {
    requestSourceImportCancel();
    return { ok: true };
  },

  'source:importPapers': async (payload, event) => {
    const send = (progress: SourceImportProgress): void => {
      try {
        if (event.sender.isDestroyed()) return;
        event.sender.send('source:progress', progress);
      } catch {
        // 窗口关闭不影响导入
      }
    };
    return importSourcePapers(getDb(), payload.paperIds, send);
  },

  'source:audit': async (payload) => {
    return auditQuestions(getDb(), {
      questionId: payload.questionId,
      repair: payload.repair !== false
    });
  }
};
