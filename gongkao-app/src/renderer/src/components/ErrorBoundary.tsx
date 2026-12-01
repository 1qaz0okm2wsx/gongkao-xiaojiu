/**
 * components/ErrorBoundary.tsx — 渲染层崩溃兜底。
 *
 * 两级使用（重要）：
 * - **根级**（main.tsx）：整窗崩溃兜底，覆盖全屏（含 `h-screen`），避免 Electron 单窗口白屏。
 * - **页面级**（App.tsx 的 `<Outlet />` 外）：单页崩溃时只替换内容区，
 *   **保留侧边栏**，用户仍可点导航离开出错页面。
 *
 * 页面级这层是踩坑后补的：某些页面（如 DrillsPage 早期版本）在 IPC 返回异常结构时会抛错，
 * 只有根级边界的话整个界面（含侧边栏）会被错误页替换，用户**被困在错误页里无法导航**。
 */
import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
  /** 页面级模式：更紧凑的布局，且不占满整屏（留给外层侧边栏） */
  compact?: boolean;
  /** 全屏路由（做题页）没有侧边栏：错误页提供回首页/历史的出口，避免用户被困住 */
  showNav?: boolean;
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
    const compact = this.props.compact === true;
    if (error !== null) {
      return (
        <div
          className={
            compact
              ? 'flex flex-col items-center justify-center gap-4 p-10'
              : 'flex h-screen flex-col items-center justify-center gap-4 bg-slate-50 p-8 dark:bg-slate-900'
          }
        >
          <h1 className="text-lg font-bold text-slate-800 dark:text-slate-100">页面出错了</h1>
          <p className="max-w-md text-center text-sm text-slate-500 dark:text-slate-400">
            {compact
              ? '这个页面渲染遇到异常，数据不受影响。可用左侧导航切到其它页面，或点「重试渲染」。'
              : '界面渲染遇到异常，数据不受影响。可尝试重新加载；若反复出现，请到「设置」导出数据并反馈。'}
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
          {this.props.showNav === true && (
            <div className="flex gap-4 text-sm">
              <a href="#/home" className="text-blue-600 underline dark:text-blue-400">
                返回首页
              </a>
              <a href="#/history" className="text-blue-600 underline dark:text-blue-400">
                练习历史
              </a>
            </div>
          )}
        </div>
      );
    }
    return this.props.children;
  }
}
