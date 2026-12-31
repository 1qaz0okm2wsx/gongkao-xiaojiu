/**
 * components/common/ConfirmHost.tsx — 全局确认框渲染器。
 *
 * 挂载一次（App 根部），由 confirmDialog() 驱动。
 * 交互：确定 / 取消 / 右上角 X / 点击遮罩 / Esc；无操作时倒计时自动取消。
 */
import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { useFocusTrap } from '@renderer/lib/focusTrap';
import {
  DEFAULT_CONFIRM_SECONDS,
  settleConfirm,
  subscribeConfirm,
  type ConfirmRequest
} from './confirm';

export function ConfirmHost(): JSX.Element | null {
  const [request, setRequest] = useState<ConfirmRequest | null>(null);
  const [remaining, setRemaining] = useState(0);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(request !== null, dialogRef, cancelRef);
  const options = request?.options;
  const seconds = options?.autoCloseSeconds ?? DEFAULT_CONFIRM_SECONDS;

  useEffect(
    () =>
      subscribeConfirm((next) => {
        setRequest(next);
        setRemaining(
          next === null ? 0 : (next.options.autoCloseSeconds ?? DEFAULT_CONFIRM_SECONDS)
        );
      }),
    []
  );

  useEffect(() => {
    if (request === null) return;
    cancelRef.current?.focus();
  }, [request]);

  useEffect(() => {
    if (request === null) return;
    if (seconds <= 0) {
      setRemaining(0);
      return;
    }
    const deadline = Date.now() + seconds * 1000;
    setRemaining(seconds);
    const timer = window.setInterval(() => {
      const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      setRemaining(left);
      if (left <= 0) {
        window.clearInterval(timer);
        settleConfirm(request.id, false);
      }
    }, 200);
    return () => window.clearInterval(timer);
  }, [request, seconds]);

  useEffect(() => {
    if (request === null) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        settleConfirm(request.id, false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [request]);

  if (request === null || options === undefined) return null;

  const cancel = (): void => settleConfirm(request.id, false);
  const confirm = (): void => settleConfirm(request.id, true);
  const danger = options.danger === true;

  return (
    <div
      className="fixed inset-0 z-[120] flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-[2px]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) cancel();
      }}
      role="presentation"
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="card w-full max-w-md overflow-hidden shadow-2xl"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
        aria-describedby="confirm-message"
      >
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3 dark:border-slate-700">
          <h2 id="confirm-title" className="text-sm font-semibold">
            {options.title ?? '公考小究'}
          </h2>
          <button
            type="button"
            className="btn-ghost -mr-1 rounded p-1"
            aria-label="取消并关闭"
            title="取消并关闭"
            onClick={cancel}
          >
            <X size={16} />
          </button>
        </div>
        <div
          id="confirm-message"
          className="max-h-[45vh] overflow-auto whitespace-pre-line px-5 py-4 text-sm leading-6 text-slate-700 dark:text-slate-200"
        >
          {options.message}
        </div>
        <div className="flex items-center justify-between gap-3 border-t border-slate-200 px-5 py-3 dark:border-slate-700">
          <span className="text-xs text-slate-400 dark:text-slate-500">
            {seconds > 0 ? `${remaining} 秒后自动取消` : '按 Esc 取消'}
          </span>
          <div className="flex shrink-0 gap-2">
            <button ref={cancelRef} type="button" className="btn-outline" onClick={cancel}>
              {options.cancelText ?? '取消'}
            </button>
            <button
              type="button"
              className={
                danger
                  ? 'btn bg-red-600 text-white hover:bg-red-700'
                  : 'btn-primary'
              }
              onClick={confirm}
            >
              {options.confirmText ?? '确定'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}