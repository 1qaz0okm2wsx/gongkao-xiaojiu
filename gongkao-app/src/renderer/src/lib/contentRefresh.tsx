/**
 * lib/contentRefresh.tsx — 内容包后台导入完成后的「数据刷新」通道。
 *
 * 为什么不用 remount：此前 App 把 contentVersion 拼进 ErrorBoundary key，
 * 导入完成时整页 Outlet 卸载重建——题目编辑器、笔记、导入向导里未保存的本地状态
 * 会全部丢失。现在只通过 context 通知页面重新拉取数据，组件实例与表单状态保持不变。
 */
import { createContext, useContext, useEffect, useRef } from 'react';

export const ContentVersionContext = createContext(0);

export function useContentVersion(): number {
  return useContext(ContentVersionContext);
}

/**
 * 内容版本变化时重新执行 load（首次挂载不额外触发，页面自己的 effect 已负责首屏加载）。
 * load 用 ref 保存，避免调用方每次渲染新建函数导致重复请求。
 */
export function useReloadOnContentChange(load: () => unknown): void {
  const version = useContentVersion();
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    if (version > 0) void loadRef.current();
  }, [version]);
}
