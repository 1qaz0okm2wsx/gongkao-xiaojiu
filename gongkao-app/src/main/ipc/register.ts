/**
 * ipc/register.ts — 统一注册所有 IPC handler（提示词 2）。
 * - 编译期保证 handlers 覆盖契约中全部通道（HandlerMap 完整映射）。
 * - 运行期对每条入参执行 Zod 校验（reqSchemas），失败抛 IpcValidationError。
 */
import { BrowserWindow, ipcMain, dialog, type IpcMainInvokeEvent } from 'electron';
import { fileURLToPath } from 'node:url';
import type { IpcChannel, IpcContract } from './contract';
import { IpcValidationError, reqSchemas } from './schemas';
import { questionHandlers } from './handlers/questionHandlers';
import { sessionHandlers } from './handlers/sessionHandlers';
import { analyticsHandlers } from './handlers/analyticsHandlers';
import { contentHandlers } from './handlers/contentHandlers';
import { contentRepoHandlers } from './handlers/contentRepoHandlers';
import { settingsHandlers } from './handlers/settingsHandlers';
import { paperHandlers } from './handlers/paperHandlers';
import { sourceHandlers } from './handlers/sourceHandlers';
import { getDb, resolveDatabasePath } from '@main/db/client';
import {
  ensurePersonalDataLayout,
  syncPracticeHistory,
  syncQuestionCollections
} from '@main/services/personalDataService';
import { repairSourceTopicOrphans } from '@main/services/sourceLibraryService';
import {
  ensureUserDataReady,
  type UserDataReadyResult
} from '@main/services/userDataService';
import { probeDatabaseHealth } from '@main/services/recoveryService';
import { reconcileRestoreArtifacts } from '@main/services/dbRestore';

export type IpcHandler<K extends IpcChannel> = (
  payload: IpcContract[K]['req'],
  event: IpcMainInvokeEvent
) => Promise<IpcContract[K]['res']> | IpcContract[K]['res'];

type HandlerMap = { [K in IpcChannel]: IpcHandler<K> };

/** 合并全部领域 handler；编译期类型仅保证结构，运行期按 reqSchemas 全通道再核对一次 */
const handlerMap: HandlerMap = {
  ...questionHandlers,
  ...sessionHandlers,
  ...analyticsHandlers,
  ...contentHandlers,
  ...contentRepoHandlers,
  ...settingsHandlers,
  ...paperHandlers,
  ...sourceHandlers
} as HandlerMap;

/**
 * P2-25：领域 handler 各自是 `Partial<{ [K in keyof IpcContract]: ... }>`，
 * 合并后的类型推断会让 keyof 永远是全部通道，`as HandlerMap` 无法在编译期暴露缺失；
 * 这里以 reqSchemas 的键（= IpcChannel 全集）运行期核对，缺失通道直接抛错而不是注册时跳过。
 */
export function missingHandlerChannels(): IpcChannel[] {
  return (Object.keys(reqSchemas) as IpcChannel[]).filter(
    (channel) => typeof handlerMap[channel] !== 'function'
  );
}

let registered = false;

/** 只接受主窗口主 frame 的 IPC；渲染层被注入子 frame / 其他页面时不能调用主进程能力。 */
function isTrustedIpcSender(event: IpcMainInvokeEvent): boolean {
  try {
    const frame = event.senderFrame;
    if (frame === null || frame !== event.sender.mainFrame) return false;
    const url = frame.url;
    const dev = process.env['ELECTRON_RENDERER_URL'];
    if (dev !== undefined && dev !== '' && url.startsWith(dev)) return true;
    if (!url.startsWith('file://')) return false;
    const file = fileURLToPath(url);
    return /[/\\]out[/\\]renderer[/\\]/.test(file);
  } catch {
    return false;
  }
}

export function registerIpcHandlers(): void {
  if (registered) return;
  const missing = missingHandlerChannels();
  if (missing.length > 0) {
    throw new Error(`IPC handler 缺失，契约通道未注册：${missing.join('、')}`);
  }
  registered = true;

  const channels = Object.keys(handlerMap) as IpcChannel[];
  for (const channel of channels) {
    ipcMain.handle(channel, async (event, payload: unknown) => {
      if (!isTrustedIpcSender(event)) {
        throw new Error('IPC 调用来源不受信任');
      }
      const schema = reqSchemas[channel];
      const parsed = schema.safeParse(payload);
      if (!parsed.success) {
        const issues = parsed.error.issues
          .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
          .join('; ');
        throw new IpcValidationError(channel, issues);
      }
      // 个人数据缓存初始化完成前，所有需要数据库的 IPC 等待；窗口本身已显示，不会整页遮挡。
      await dataReadyPromise;
      // parsed.data 已通过与契约对齐的 schema 校验（编译期保证输出类型 = Req）。
      // 此处单一断言用于绕过“联合函数调用时参数取交集”的 TS 限制，且与校验结果一致。
      const handler = handlerMap[channel] as (payload: unknown, event: IpcMainInvokeEvent) => unknown;
      return handler(parsed.data, event);
    });
  }

  // 个人数据初始化不再阻塞窗口创建：窗口先出现，下面这个 Promise 在后台完成。
  // 所有 IPC handler 会 await 它；因此首页/统计等查询会等本地 JSON 缓存准备好再返回，
  // 但界面本身不被整页遮挡，导航和按钮仍可操作。
  startUserDataInitialization();
}

/* ============================== 后台个人数据初始化 ============================== */

let resolveDataReady: ((result: UserDataReadyResult) => void) | null = null;
let dataInitStarted = false;
const dataReadyPromise: Promise<UserDataReadyResult> = new Promise((resolve) => {
  resolveDataReady = resolve;
});

function broadcastDataReady(result: UserDataReadyResult): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('app:dataReady', result);
  }
}

/**
 * 窗口创建后调用：在后台创建个人数据目录、按需从 user-data 重建缓存、把结果通知渲染层。
 * 任何异常都必须 resolve，不能让所有 IPC 永久挂起；失败时只提示，不覆盖真源。
 */
export function startUserDataInitialization(): void {
  if (dataInitStarted) return;
  dataInitStarted = true;
  setTimeout(() => {
    let result: UserDataReadyResult = { action: 'none' };
    try {
      // S-7：先对账恢复残留（清理 staging、只留最新安全副本、当前库缺失/损坏时自动还原），
      // 必须在 probeDatabaseHealth / getDb 之前（本函数不建库、不迁移）。
      try {
        const reconciled = reconcileRestoreArtifacts(resolveDatabasePath());
        if (reconciled.action !== 'none') {
          console.log(
            `[restore] 启动对账：${reconciled.action}${reconciled.detail !== undefined ? `（${reconciled.detail}）` : ''}`
          );
        }
      } catch (error) {
        console.warn('[restore] 启动对账失败:', error);
      }
      // 数据库已经损坏时，恢复页会接管；这里再 getDb/导入 personal-data 只会
      // 抛出 SqliteError 并叠加一个「个人数据未自动同步」警告框，误导用户。
      // 健康但首次启动才建目录/重建缓存。
      const health = probeDatabaseHealth();
      if (!health.healthy) {
        result = {
          action: 'none',
          detail: `数据库不可用，已跳过个人数据同步，等待恢复（${health.error ?? '未知原因'}）`
        };
        console.log(`[user-data] 后台初始化：跳过（${result.detail}）`);
      } else {
        const personalRoot = ensurePersonalDataLayout();
        console.log(`[personal] 个人数据目录：${personalRoot}`);
        result = ensureUserDataReady(getDb());
        console.log(
          `[user-data] 后台初始化：${result.action}${result.detail !== undefined ? `（${result.detail}）` : ''}`
        );
      }
    } catch (error) {
      console.warn('[personal] 个人数据目录/重建失败:', error);
      result = { action: 'failed', detail: String(error) };
    }
    // 初始化完成后才允许其他 IPC 继续；先 resolve 再发事件，避免事件回调里的查询再次等待。
    resolveDataReady?.(result);
    resolveDataReady = null;
    broadcastDataReady(result);
    if (result.action === 'failed' || result.action === 'conflict') {
      setTimeout(() => {
        void dialog.showMessageBox({
          type: 'warning',
          title: '个人数据未自动同步',
          message:
            result.action === 'conflict'
              ? '桌面 user-data 比当前缓存更新，应用已停止自动导出，避免覆盖较新的个人数据。'
              : '桌面 user-data 无法安全导入，应用已停止自动导出，避免空数据库覆盖原始数据。',
          detail: `${result.detail ?? ''}\n\n请先备份桌面 gongkao-xiaojiu 文件夹，再检查 manifest.json 或使用设置页的数据恢复功能。`,
          buttons: ['知道了'],
          noLink: true
        });
      }, 300);
    } else {
      // 缓存就绪后，低优先级修复孤儿题与派生视图；不阻塞窗口。
      setTimeout(() => {
        try {
          const repaired = repairSourceTopicOrphans(getDb());
          if (repaired > 0) {
            console.log(`[source-compose] 已把 ${repaired} 道无试卷关联的源题挂回隐藏组卷`);
          }
          syncQuestionCollections(getDb());
          syncPracticeHistory(getDb());
        } catch (error) {
          console.warn('[personal] 后台派生视图同步失败:', error);
        }
      }, 2000).unref();
    }
  }, 0).unref();
}
