/**
 * components/common/confirm.ts — 全局异步确认框（替代 window.confirm）。
 *
 * 原生 window.confirm 会阻塞渲染进程且只能等用户点击，无法自动取消；本模块提供：
 * - Promise<boolean>，确认 true / 取消 false；
 * - ConfirmHost 统一渲染，支持 X、Esc、点击遮罩取消；
 * - 默认倒计时自动取消（防止弹窗长期挂着）；
 * - 同一时间只保留一个确认框，新请求会把旧请求按“取消”结算。
 */

export interface ConfirmOptions {
  title?: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  /** 危险操作：确认按钮用红色 */
  danger?: boolean;
  /** 自动取消秒数；0 表示不自动关闭。默认 12 秒。 */
  autoCloseSeconds?: number;
}

export interface ConfirmRequest {
  id: number;
  options: ConfirmOptions;
  resolve: (value: boolean) => void;
}

type Listener = (request: ConfirmRequest | null) => void;

let listener: Listener | null = null;
let active: ConfirmRequest | null = null;
let seq = 0;

export const DEFAULT_CONFIRM_SECONDS = 12;

/** 弹出确认框；字符串等价于只传 message。 */
export function confirmDialog(options: ConfirmOptions | string): Promise<boolean> {
  const normalized: ConfirmOptions = typeof options === 'string' ? { message: options } : options;
  return new Promise<boolean>((resolve) => {
    if (active !== null) {
      // 旧确认框被新请求顶掉，按取消处理，避免 Promise 永远挂起。
      const previous = active;
      active = null;
      previous.resolve(false);
    }
    const request: ConfirmRequest = { id: ++seq, options: normalized, resolve };
    active = request;
    listener?.(request);
  });
}

/** ConfirmHost 订阅；挂载时立即拿到可能已存在的请求。 */
export function subscribeConfirm(next: Listener): () => void {
  listener = next;
  next(active);
  return () => {
    if (listener === next) listener = null;
  };
}

/** 结算指定请求；id 不匹配（已被替换）时忽略。 */
export function settleConfirm(id: number, value: boolean): void {
  if (active === null || active.id !== id) return;
  const request = active;
  active = null;
  listener?.(null);
  request.resolve(value);
}