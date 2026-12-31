/**
 * lib/focusTrap.ts — F19-11：弹窗焦点陷阱 hook。
 *
 * 打开时聚焦容器内首个可聚焦元素（或指定的初始焦点），Tab / Shift+Tab 在容器内循环，
 * 关闭/卸载时把焦点还给打开前的元素。不依赖 @radix-ui（项目未引用它）。
 */
import { useEffect, type RefObject } from 'react';

export const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'textarea:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  '[tabindex]:not([tabindex="-1"])'
].join(',');

export function collectFocusable(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => el.getAttribute('aria-hidden') !== 'true' && el.tabIndex >= 0
  );
}

/**
 * 当前打开的焦点陷阱栈：嵌套弹窗（如编辑弹窗上再弹 ConfirmHost）只有最上层陷阱处理 Tab，
 * 否则下层陷阱会把焦点从上层弹窗抢回去。
 */
const activeTraps: symbol[] = [];

export function useFocusTrap<T extends HTMLElement>(
  active: boolean,
  containerRef: RefObject<T>,
  initialFocusRef?: RefObject<HTMLElement>
): void {
  useEffect(() => {
    if (!active) return;
    const container = containerRef.current;
    if (container === null) return;
    const token = Symbol('focus-trap');
    activeTraps.push(token);
    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const initial =
      initialFocusRef?.current ?? collectFocusable(container)[0] ?? container;
    initial.focus();

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Tab') return;
      if (activeTraps[activeTraps.length - 1] !== token) return;
      const items = collectFocusable(container);
      if (items.length === 0) {
        event.preventDefault();
        container.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      if (first === undefined || last === undefined) return;
      const activeEl = document.activeElement;
      const inside = activeEl instanceof Node && container.contains(activeEl);
      if (event.shiftKey) {
        if (!inside || activeEl === first) {
          event.preventDefault();
          last.focus();
        }
      } else if (!inside || activeEl === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      const index = activeTraps.indexOf(token);
      if (index >= 0) activeTraps.splice(index, 1);
      if (previouslyFocused !== null && document.contains(previouslyFocused)) {
        previouslyFocused.focus();
      }
    };
  }, [active, containerRef, initialFocusRef]);
}
