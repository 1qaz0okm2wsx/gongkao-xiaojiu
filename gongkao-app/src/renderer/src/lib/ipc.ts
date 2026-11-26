/**
 * lib/ipc.ts — 渲染进程侧类型安全 IPC 封装（提示词 2）。
 * window.api 由 preload 注入；本模块提供统一入口与错误规整。
 */
import type { IpcChannel, IpcContract, IpcEventChannel, IpcEventContract } from '@main/ipc/contract';

export class IpcClientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IpcClientError';
  }
}

export async function invoke<K extends IpcChannel>(
  channel: K,
  payload: IpcContract[K]['req']
): Promise<IpcContract[K]['res']> {
  try {
    return await window.api.invoke(channel, payload);
  } catch (error: unknown) {
    // Electron invoke 会把主进程 Error 序列化为 message 字符串或 Error
    const message =
      error instanceof Error ? error.message : typeof error === 'string' ? error : String(error);
    throw new IpcClientError(message);
  }
}

export function onEvent<K extends IpcEventChannel>(
  channel: K,
  listener: (payload: IpcEventContract[K]) => void
): () => void {
  return window.api.on(channel, listener);
}

/** 非 React 场景的便捷封装 */
export const ipc = { invoke, onEvent };
