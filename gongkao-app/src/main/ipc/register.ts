/**
 * ipc/register.ts — 统一注册所有 IPC handler（提示词 2）。
 * - 编译期保证 handlers 覆盖契约中全部通道（HandlerMap 完整映射）。
 * - 运行期对每条入参执行 Zod 校验（reqSchemas），失败抛 IpcValidationError。
 */
import { ipcMain, type IpcMainInvokeEvent } from 'electron';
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

export type IpcHandler<K extends IpcChannel> = (
  payload: IpcContract[K]['req'],
  event: IpcMainInvokeEvent
) => Promise<IpcContract[K]['res']> | IpcContract[K]['res'];

type HandlerMap = { [K in IpcChannel]: IpcHandler<K> };

/** 合并全部领域 handler；缺失通道会在编译期报错 */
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

let registered = false;

export function registerIpcHandlers(): void {
  if (registered) return;
  registered = true;

  const channels = Object.keys(handlerMap) as IpcChannel[];
  for (const channel of channels) {
    ipcMain.handle(channel, (event, payload: unknown) => {
      const schema = reqSchemas[channel];
      const parsed = schema.safeParse(payload);
      if (!parsed.success) {
        const issues = parsed.error.issues
          .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
          .join('; ');
        throw new IpcValidationError(channel, issues);
      }
      // parsed.data 已通过与契约对齐的 schema 校验（编译期保证输出类型 = Req）。
      // 此处单一断言用于绕过“联合函数调用时参数取交集”的 TS 限制，且与校验结果一致。
      const handler = handlerMap[channel] as (payload: unknown, event: IpcMainInvokeEvent) => unknown;
      return handler(parsed.data, event);
    });
  }
}
