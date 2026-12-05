/**
 * main/closeRecovery.ts — 关闭保存失败后的用户动作桥。
 *
 * 主进程入口（index.ts）持有窗口 / 退出状态，IPC handler 又不能直接 import index.ts
 * （会形成循环依赖），因此用一个小模块注入回调：
 * - `retry`：重新执行关闭前保存（失败会再次最小化并提示）；
 * - `forceQuit`：用户明确选择“不保存直接退出”时才真正退出。
 *
 * 默认行为（点窗口 X 且保存失败）是**最小化并保持运行**，不会自动退出。
 */
export type CloseRecoveryAction = 'retry' | 'forceQuit';

interface CloseRecoveryActions {
  retry: () => void;
  forceQuit: () => void;
}

let actions: CloseRecoveryActions | null = null;

export function setCloseRecoveryActions(next: CloseRecoveryActions): void {
  actions = next;
}

export function runCloseRecovery(action: CloseRecoveryAction): void {
  if (actions === null) {
    throw new Error('关闭恢复入口尚未初始化');
  }
  if (action === 'retry') actions.retry();
  else actions.forceQuit();
}
