/**
 * ipc/handlers/contentRepoHandlers.ts — GitHub 私有仓库配置 / 下载导入 handler。
 *
 * 只负责：配置读写、下载、清理与错误转中文；分片校验后的导入与数据库恢复
 * 全部委托给 contentPackService.importOrRecoverFromPackDirectory。
 * 取消标志复用 contentPackService.isContentCancelRequested（由 content:cancel 设置）。
 */
import type { IpcMainInvokeEvent } from 'electron';
import type { IpcContract } from '../contract';
import type { ContentProgress } from '@shared/types';
import {
  ContentCancelledError,
  downloadRepoPack,
  getContentRepoConfigView,
  saveContentRepoConfig,
  type DownloadedRepoPack
} from '@main/services/contentRepoService';
import {
  importOrRecoverFromPackDirectory,
  isContentCancelRequested
} from '@main/services/contentPackService';

type Handler<K extends keyof IpcContract> = (
  payload: IpcContract[K]['req'],
  event: IpcMainInvokeEvent
) => Promise<IpcContract[K]['res']> | IpcContract[K]['res'];

/** 导入服务可能抛出自己定义的取消错误；统一按中文「已取消」返回 */
function isCancellationError(error: unknown): boolean {
  if (error instanceof ContentCancelledError) return true;
  if (error instanceof Error) {
    return error.name === 'ContentCancelledError' || error.message.includes('已取消');
  }
  return false;
}

export const contentRepoHandlers: Partial<{
  [K in keyof IpcContract]: Handler<K>;
}> = {
  'content:repoConfigGet': () => {
    return { config: getContentRepoConfigView() };
  },

  'content:repoConfigSet': (payload) => {
    return { config: saveContentRepoConfig(payload) };
  },

  'content:repoImport': async (_payload, event) => {
    const sendProgress = (progress: ContentProgress): void => {
      try {
        event.sender.send('content:progress', progress);
      } catch {
        // 窗口已关闭时进度事件发送失败，不影响后台导入
      }
    };

    let downloaded: DownloadedRepoPack | null = null;
    try {
      // 下载阶段进度 0–100；下载完成后 importOrRecoverFromPackDirectory 继续以 import 阶段推送。
      downloaded = await downloadRepoPack({
        onProgress: sendProgress,
        shouldCancel: isContentCancelRequested
      });
      const result = await importOrRecoverFromPackDirectory(downloaded.packDir, {
        source: 'repo',
        onProgress: sendProgress,
        shouldCancel: isContentCancelRequested
      });
      return { result };
    } catch (error) {
      if (isCancellationError(error)) {
        throw new Error('已取消');
      }
      throw error;
    } finally {
      downloaded?.cleanup();
    }
  }
};
