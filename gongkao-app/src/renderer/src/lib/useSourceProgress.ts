/**
 * lib/useSourceProgress.ts — 订阅主进程 source:progress（地区源卷导入实时题数/速度）。
 */
import { useEffect, useState } from 'react';
import { onEvent } from '@renderer/lib/ipc';
import type { SourceImportProgress } from '@shared/types';

export function useSourceProgress(): SourceImportProgress | null {
  const [progress, setProgress] = useState<SourceImportProgress | null>(null);
  useEffect(() => {
    const off = onEvent('source:progress', (payload) => setProgress(payload));
    return () => off();
  }, []);
  return progress;
}
