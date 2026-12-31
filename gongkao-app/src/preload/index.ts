/**
 * preload/index.ts — contextBridge 暴露窄接口（提示词 2）。
 *
 * - 只暴露 invoke / on 两个方法，通道白名单硬编码自契约常量。
 * - 不暴露 ipcRenderer 本体；渲染进程无法触达任意通道。
 * - on() 返回清理函数，供 React useEffect 的 StrictMode 清理使用。
 */
import { contextBridge, ipcRenderer } from 'electron';
import type { IpcApi, IpcChannel, IpcContract, IpcEventChannel, IpcEventContract } from '@main/ipc/contract';

/** invoke 通道白名单（与 IpcContract 键一致，新增通道时同步维护） */
const INVOKE_CHANNELS: ReadonlySet<string> = new Set<string>([
  'question:list',
  'question:detail',
  'question:save',
  'question:delete',
  'question:dedupeScan',
  'question:mergeDuplicates',
  'question:history',
  'question:export',
  'tag:list',
  'tag:create',
  'import:parseFile',
  'import:remapCsv',
  'import:execute',
  'import:batches',
  'import:deleteBatch',
  'session:start',
  'session:saveAnswer',
  'session:setErrorReason',
  'session:finish',
  'session:get',
  'session:setPaused',
  'session:summary',
  'session:list',
  'session:delete',
  'session:startByScope',
  'paper:compose',
  'paper:composeAndStart',
  'paper:wrongPool',
  'paper:sources',
  'paper:listSources',
  'paper:startSource',
  'paper:detail',
  'paper:openPdf',
  'source:library',
  'source:stats',
  'source:setRoot',
  'source:pickRoot',
  'source:refreshIndex',
  'source:importPapers',
  'source:cancelImport',
  'source:audit',
  'analytics:moduleSummary',
  'analytics:errorDistribution',
  'analytics:subModuleHeatmap',
  'analytics:subModuleCatalog',
  'analytics:scoreDistribution',
  'analytics:sessionScore',
  'analytics:knowledgeCounts',
  'wrongbook:setOverride',
  'analytics:radar',
  'analytics:overview',
  'analytics:moduleGaps',
  'analytics:scoreTrend',
  'goals:get',
  'goals:set',
  'taxonomy:alignSuggestions',
  'taxonomy:applyAlignment',
  'taxonomy:byModule',
  'ai:getConfig',
  'ai:setConfig',
  'ai:diagnose',
  'ai:cancel',
  'ai:explainQuestion',
  'ai:analysisHistory',
  'drill:generate',
  'drill:list',
  'drill:get',
  'drill:updateStatus',
  'drill:delete',
  'drill:start',
  'notes:list',
  'notes:get',
  'notes:save',
  'notes:delete',
  'notes:export',
  'notes:exportAll',
  'db:backup',
  'db:restore',
  'userdata:conflictStatus',
  'userdata:resolveConflict',
  'essay:saveDraft',
  'essay:listDrafts',
  'essay:getDraft',
  'essay:evaluate',
  'essay:getHighlights',
  'essay:saveHighlights',
  'settings:get',
  'settings:set',
  'draft:get',
  'draft:set',
  'dialog:openFile',
  'app:info',
  'app:beep',
  'app:closeRecovery',
  'app:openDataDir',
  'content:status',
  'content:ensureBundled',
  'shenlun:listPapers',
  'shenlun:importPaper',
  'content:pickPack',
  'content:restoreFromBundle',
  'content:repoConfigGet',
  'content:repoConfigSet',
  'content:repoImport',
  'content:cancel',
  'recovery:restoreBackup'
]);

/** 事件通道白名单（主 -> 渲染） */
const EVENT_CHANNELS: ReadonlySet<string> = new Set<string>([
  'import:progress',
  'content:progress',
  'source:progress',
  'app:dataReady',
  'app:closeSaveFailed'
]);

const api: IpcApi = {
  invoke<K extends IpcChannel>(channel: K, payload: IpcContract[K]['req']): Promise<IpcContract[K]['res']> {
    if (!INVOKE_CHANNELS.has(channel)) {
      return Promise.reject(new Error(`未授权的 IPC 通道: ${String(channel)}`));
    }
    return ipcRenderer.invoke(channel, payload);
  },
  on<K extends IpcEventChannel>(
    channel: K,
    listener: (payload: IpcEventContract[K]) => void
  ): () => void {
    if (!EVENT_CHANNELS.has(channel)) {
      throw new Error(`未授权的 IPC 事件通道: ${String(channel)}`);
    }
    const wrapped = (_event: unknown, payload: IpcEventContract[K]): void => {
      listener(payload);
    };
    ipcRenderer.on(channel, wrapped);
    return () => {
      ipcRenderer.removeListener(channel, wrapped);
    };
  }
};

contextBridge.exposeInMainWorld('api', api);
