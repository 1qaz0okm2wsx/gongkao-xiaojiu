/**
 * lib/useContentProgress.ts — 订阅主进程 content:progress 事件（StrictMode 清理安全）。
 */
import { useEffect, useState } from 'react';
import { onEvent } from '@renderer/lib/ipc';
import type { ContentProgress } from '@shared/types';

export function useContentProgress(): ContentProgress | null {
  const [progress, setProgress] = useState<ContentProgress | null>(null);
  useEffect(() => {
    const off = onEvent('content:progress', (payload) => setProgress(payload));
    return () => off();
  }, []);
  return progress;
}
