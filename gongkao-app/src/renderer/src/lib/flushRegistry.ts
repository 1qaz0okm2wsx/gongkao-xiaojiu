/**
 * 关闭前 flush 注册表。
 *
 * 主进程在窗口 close/before-quit 时会先调用页面里的 window.__gongkaoFlushAll()，
 * 等待笔记/申论/草稿纸等防抖编辑器把内容写入 SQLite，再执行 user-data 导出。
 * 这样关闭流程不会因为 2–3 秒的 debounce 窗口丢失最后一段输入。
 */
type FlushCallback = () => Promise<void> | void;

export interface FlushResult {
  ok: boolean;
  /** 失败回调的可读原因；关闭流程必须据此阻止“完整保存”提示 */
  failures: string[];
}

const callbacks = new Set<FlushCallback>();

export function registerFlush(callback: FlushCallback): () => void {
  callbacks.add(callback);
  return () => callbacks.delete(callback);
}

export async function flushAllPending(): Promise<FlushResult> {
  const failures: string[] = [];
  const tasks = [...callbacks].map(async (callback) => {
    try {
      await callback();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(message);
      console.warn('[flush] 组件保存失败:', error);
    }
  });
  await Promise.all(tasks);
  return { ok: failures.length === 0, failures };
}

declare global {
  interface Window {
    __gongkaoFlushAll?: () => Promise<FlushResult>;
  }
}

export function installFlushBridge(): void {
  window.__gongkaoFlushAll = flushAllPending;
}
