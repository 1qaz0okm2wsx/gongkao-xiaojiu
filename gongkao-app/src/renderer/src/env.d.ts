/// <reference types="vite/client" />
import type { IpcApi } from '@main/ipc/contract';

declare global {
  interface Window {
    api: IpcApi;
  }
}

export {};
