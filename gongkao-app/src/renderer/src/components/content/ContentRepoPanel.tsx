/**
 * components/content/ContentRepoPanel.tsx — 设置页「GitHub 私有仓库」卡片。
 *
 * 安全边界：
 * - 访问令牌 type=password，挂载后永远不回显（保存成功即清空输入框）；
 * - 令牌由主进程 safeStorage 加密保存，渲染层只拿得到 hasToken；
 * - 应用运行时只下载内容包，不上传任何本地数据库、作答、笔记或凭证。
 */
import { useEffect, useRef, useState } from 'react';
import { invoke } from '@renderer/lib/ipc';
import { useContentProgress } from '@renderer/lib/useContentProgress';
import { ContentProgressBar } from '@renderer/components/content/ContentProgressBar';
import { confirmDialog } from '@renderer/components/common/confirm';
import type { ContentRepoConfigView } from '@shared/types';
import { Download, Save } from 'lucide-react';

interface ContentRepoPanelProps {
  onChanged?: (() => void) | undefined;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : String(error);
}

export function ContentRepoPanel({ onChanged }: ContentRepoPanelProps = {}): JSX.Element {
  const progress = useContentProgress();
  // 上一次操作残留的 done/100% 进度不是本次进度：开始新导入时先忽略旧值
  const progressAtStart = useRef(progress);

  const [repo, setRepo] = useState('');
  const [branch, setBranch] = useState('main');
  const [repoPath, setRepoPath] = useState('');
  const [token, setToken] = useState('');
  const [hasToken, setHasToken] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [importing, setImporting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [savedTip, setSavedTip] = useState(false);
  const [resultMsg, setResultMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const applyConfig = (config: ContentRepoConfigView): void => {
    setRepo(config.repo);
    setBranch(config.branch.length > 0 ? config.branch : 'main');
    setRepoPath(config.path);
    setHasToken(config.hasToken);
  };

  useEffect(() => {
    let active = true;
    const load = async (): Promise<void> => {
      try {
        const { config } = await invoke('content:repoConfigGet', {});
        if (!active) return;
        applyConfig(config);
      } catch (err) {
        if (active) setError(errorMessage(err));
      } finally {
        if (active) setLoading(false);
      }
    };
    void load();
    return () => {
      active = false;
    };
  }, []);

  const saveConfig = async (): Promise<void> => {
    setError(null);
    setSavedTip(false);
    setSaving(true);
    try {
      const trimmedToken = token.trim();
      const { config } = await invoke('content:repoConfigSet', {
        repo,
        branch,
        path: repoPath,
        ...(trimmedToken.length > 0 ? { token: trimmedToken } : {})
      });
      applyConfig(config);
      setToken(''); // 永不回显令牌
      setSavedTip(true);
      setTimeout(() => setSavedTip(false), 1500);
      onChanged?.();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const importFromRepo = async (): Promise<void> => {
    const confirmed = await confirmDialog({
      title: '从仓库导入题库',
      message:
        '将从 GitHub 私有仓库下载题库内容包并导入本地题库。\n\n' +
        '· 幂等：已导入的同一版本会跳过，不会重复写库\n' +
        '· 只下载内容包，不会上传本地数据库、作答、笔记或凭证\n\n' +
        '确定继续吗？',
      confirmText: '继续导入'
    });
    if (!confirmed) return;

    setError(null);
    setResultMsg(null);
    progressAtStart.current = progress;
    setImporting(true);
    setCancelling(false);
    try {
      const { result } = await invoke('content:repoImport', {});
      const failures = result.failures ?? [];
      const failureText =
        failures.length > 0
          ? `；仍有 ${failures.length} 题失败（${failures.slice(0, 3).join('；')}${failures.length > 3 ? '…' : ''}）`
          : '';
      setResultMsg(
        (result.cancelled
          ? `已取消：已处理 ${result.imported} 题（跳过 ${result.skipped} 题），已完成部分保留`
          : `导入完成：新增 ${result.imported} 题，跳过 ${result.skipped} 题（共 ${result.total} 题）`) +
          failureText
      );
      onChanged?.();
    } catch (err) {
      const message = errorMessage(err);
      setError(message.includes('已取消') ? '已取消' : message);
    } finally {
      setImporting(false);
      setCancelling(false);
    }
  };

  const cancelImport = async (): Promise<void> => {
    setCancelling(true);
    try {
      await invoke('content:cancel', {});
    } catch (err) {
      setError(errorMessage(err));
      setCancelling(false);
    }
  };

  return (
    <section className="card p-4">
      <h2 className="mb-1 text-sm font-semibold">GitHub 私有仓库（题库留档 / 恢复）</h2>
      <p className="mb-3 text-xs text-slate-400">
        把安装包内的 <code>content-packs/&lt;packId&gt;/</code> 目录提交到私有仓库后，可在此手动拉取；
        数据库损坏时也可用它恢复题库。应用运行时只下载内容包，绝不上传本地数据库、作答、笔记或凭证。
      </p>

      {loading ? (
        <p className="text-xs text-slate-400">正在读取仓库配置…</p>
      ) : (
        <div className="space-y-3 text-sm">
          <label className="flex items-center gap-3">
            <span className="w-24 shrink-0 text-slate-500">仓库</span>
            <input
              className="input flex-1"
              placeholder="owner/repo"
              value={repo}
              disabled={importing}
              onChange={(e) => setRepo(e.target.value)}
            />
          </label>
          <label className="flex items-center gap-3">
            <span className="w-24 shrink-0 text-slate-500">分支</span>
            <input
              className="input flex-1"
              placeholder="main"
              value={branch}
              disabled={importing}
              onChange={(e) => setBranch(e.target.value)}
            />
          </label>
          <label className="flex items-center gap-3">
            <span className="w-24 shrink-0 text-slate-500">目录</span>
            <input
              className="input flex-1"
              placeholder="content-packs/fenbi-2026"
              value={repoPath}
              disabled={importing}
              onChange={(e) => setRepoPath(e.target.value)}
            />
          </label>
          <label className="flex items-center gap-3">
            <span className="w-24 shrink-0 text-slate-500">访问令牌</span>
            <input
              className="input flex-1"
              type="password"
              autoComplete="off"
              placeholder={
                hasToken ? '已保存（留空保持不变）' : 'Fine-grained token（Contents: Read）'
              }
              value={token}
              disabled={importing}
              onChange={(e) => setToken(e.target.value)}
            />
          </label>

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              className="btn-primary"
              disabled={saving || importing}
              onClick={() => void saveConfig()}
            >
              <Save size={14} /> {saving ? '保存中…' : '保存配置'}
            </button>
            <button
              type="button"
              className="btn-outline"
              disabled={importing}
              onClick={() => void importFromRepo()}
            >
              <Download size={14} /> {importing ? '正在拉取…' : '从仓库拉取并导入内容包'}
            </button>
            <span className="text-xs text-green-600">{savedTip ? '已保存 ✓' : ''}</span>
            {hasToken && <span className="text-xs text-slate-400">已保存令牌（令牌永不出主进程）</span>}
          </div>

          {importing && progress !== null && progress !== progressAtStart.current && (
            <ContentProgressBar
              progress={progress}
              onCancel={() => void cancelImport()}
              cancelling={cancelling}
            />
          )}

          {resultMsg !== null && (
            <p className="text-xs text-green-600 dark:text-green-400">{resultMsg}</p>
          )}
          {error !== null && <p className="text-xs text-red-600 dark:text-red-400">{error}</p>}

          <p className="text-xs text-slate-400">
            令牌经 Electron safeStorage 加密保存，界面只显示「已保存」状态；建议使用 fine-grained
            token 并仅授予目标仓库 <code>Contents: Read</code> 权限。
          </p>
        </div>
      )}
    </section>
  );
}
