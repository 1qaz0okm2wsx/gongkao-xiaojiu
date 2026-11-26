/**
 * components/ErrorBoundary.tsx — 渲染层崩溃兜底：任何组件抛错时展示友好错误页与重载按钮，
 * 避免整窗白屏（Electron 单窗口应用没有浏览器刷新入口兜底）。
 */
import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[ErrorBoundary]', error, info.componentStack);
  }

  override render(): ReactNode {
    const { error } = this.state;
    if (error !== null) {
      return (
        <div className="flex h-screen flex-col items-center justify-center gap-4 bg-slate-50 p-8 dark:bg-slate-900">
          <h1 className="text-lg font-bold text-slate-800 dark:text-slate-100">页面出错了</h1>
          <p className="max-w-md text-center text-sm text-slate-500 dark:text-slate-400">
            界面渲染遇到异常，数据不受影响。可尝试重新加载；若反复出现，请到「设置」导出数据并反馈。
          </p>
          <pre className="max-w-xl overflow-auto rounded-md bg-slate-100 p-3 text-xs text-slate-600 dark:bg-slate-800 dark:text-slate-300">
            {error.message}
          </pre>
          <div className="flex gap-3">
            <button
              type="button"
              className="rounded-md border border-slate-300 px-4 py-1.5 text-sm dark:border-slate-600"
              onClick={() => this.setState({ error: null })}
            >
              重试渲染
            </button>
            <button
              type="button"
              className="rounded-md bg-blue-500 px-4 py-1.5 text-sm text-white"
              onClick={() => window.location.reload()}
            >
              重新加载应用
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
