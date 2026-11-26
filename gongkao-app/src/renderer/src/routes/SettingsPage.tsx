/**
 * routes/SettingsPage.tsx — 设置（提示词 7/9）：
 * AI 配置（safeStorage 加密保存、只写不读）、外观、应用信息（数据库位置等）。
 */
import { useEffect, useState } from 'react';
import { invoke } from '@renderer/lib/ipc';
import { AI_DEFAULT_BASE_URLS, AI_PROVIDER_LABELS } from '@shared/constants';
import type { AiConfigView, AiProvider } from '@shared/types';
import { useSettingsStore } from '@renderer/stores/settingsStore';
import { HardDriveDownload, Save, FolderOpen } from 'lucide-react';
import type { AppInfo } from '@shared/types';

export function SettingsPage(): JSX.Element {
  const appearance = useSettingsStore((s) => s.appearance);
  const updateAppearance = useSettingsStore((s) => s.update);

  const [config, setConfig] = useState<AiConfigView | null>(null);
  const [provider, setProvider] = useState<AiProvider>('openai_compatible');
  const [baseUrl, setBaseUrl] = useState(AI_DEFAULT_BASE_URLS['openai_compatible'] ?? '');
  const [model, setModel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [savedTip, setSavedTip] = useState(false);
  const [backupMsg, setBackupMsg] = useState<string | null>(null);
  const [dataDirMsg, setDataDirMsg] = useState<string | null>(null);

  const backupDb = async (): Promise<void> => {
    try {
      const res = await invoke('db:backup', {});
      setBackupMsg(res.savedPath !== null ? `已备份到 ${res.savedPath}` : '已取消备份');
    } catch (err) {
      setBackupMsg(`备份失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const openDataDir = async (): Promise<void> => {
    try {
      await invoke('app:openDataDir', {});
      setDataDirMsg('已在系统文件管理器中打开数据目录');
    } catch (err) {
      setDataDirMsg(`打开失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const load = async (): Promise<void> => {
      try {
        const [cfgRes, infoRes] = await Promise.all([
          invoke('ai:getConfig', {}),
          invoke('app:info', {})
        ]);
        setConfig(cfgRes.config);
        setProvider(cfgRes.config.provider);
        setBaseUrl(cfgRes.config.baseUrl);
        setModel(cfgRes.config.model);
        setInfo(infoRes.info);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    };
    void load();
  }, []);

  const saveAi = async (): Promise<void> => {
    setError(null);
    try {
      await invoke('ai:setConfig', { provider, baseUrl, model, apiKey });
      setApiKey(''); // 清空输入，安全考虑不回显
      setSavedTip(true);
      setTimeout(() => setSavedTip(false), 1500);
      const cfgRes = await invoke('ai:getConfig', {});
      setConfig(cfgRes.config);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="mx-auto max-w-2xl space-y-6 p-6">
      <h1 className="text-xl font-bold">设置</h1>

      {/* AI 配置 */}
      <section className="card p-4">
        <h2 className="mb-3 text-sm font-semibold">AI 配置（可选增强；未配置时规则功能全部可用）</h2>
        <div className="space-y-3 text-sm">
          <label className="flex items-center gap-3">
            <span className="w-24 shrink-0 text-slate-500">服务商</span>
            <select
              className="input flex-1"
              value={provider}
              onChange={(e) => {
                const p = e.target.value as AiProvider;
                setProvider(p);
                setBaseUrl(AI_DEFAULT_BASE_URLS[p] ?? '');
              }}
            >
              {(Object.keys(AI_PROVIDER_LABELS) as AiProvider[]).map((p) => (
                <option key={p} value={p}>
                  {AI_PROVIDER_LABELS[p]}
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-3">
            <span className="w-24 shrink-0 text-slate-500">Base URL</span>
            <input className="input flex-1" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
          </label>
          <label className="flex items-center gap-3">
            <span className="w-24 shrink-0 text-slate-500">模型名</span>
            <input
              className="input flex-1"
              placeholder="如 deepseek-chat / qwen2.5:7b"
              value={model}
              onChange={(e) => setModel(e.target.value)}
            />
          </label>
          <label className="flex items-center gap-3">
            <span className="w-24 shrink-0 text-slate-500">API Key</span>
            <input
              className="input flex-1"
              type="password"
              placeholder={config?.hasKey === true ? '已保存（输入新值可覆盖，留空保持不变）' : 'sk-…（经 safeStorage 加密存储）'}
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
            />
          </label>
          <div className="flex items-center gap-3">
            <button type="button" className="btn-primary" onClick={() => void saveAi()}>
              <Save size={14} /> 保存 AI 配置
            </button>
            <span className="text-xs text-green-600">{savedTip ? '已保存 ✓' : ''}</span>
            {config?.hasKey === true && <span className="text-xs text-slate-400">已配置密钥（密钥永不出主进程）</span>}
          </div>
          <p className="text-xs text-slate-400">
            所有 AI 请求 30 秒超时、最多重试 1 次；失败自动降级为规则模式。Prompt 不含本地路径与设备信息。
          </p>
        </div>
      </section>

      {/* 外观 */}
      <section className="card p-4">
        <h2 className="mb-3 text-sm font-semibold">外观</h2>
        <div className="flex flex-wrap gap-4 text-sm">
          <div className="flex items-center gap-2">
            <span className="text-slate-500">字号</span>
            {(['sm', 'md', 'lg'] as const).map((fs) => (
              <button
                key={fs}
                type="button"
                className={`chip ${appearance.fontSize === fs ? 'border-blue-500 text-blue-600' : 'border-slate-300'}`}
                onClick={() => void updateAppearance({ fontSize: fs })}
              >
                {fs === 'sm' ? '小' : fs === 'md' ? '中' : '大'}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <span className="text-slate-500">主题</span>
            {(['light', 'dark'] as const).map((t) => (
              <button
                key={t}
                type="button"
                className={`chip ${appearance.theme === t ? 'border-blue-500 text-blue-600' : 'border-slate-300'}`}
                onClick={() => void updateAppearance({ theme: t })}
              >
                {t === 'light' ? '日间' : '夜间'}
              </button>
            ))}
          </div>
        </div>
      </section>

      {/* 应用信息 */}
      <section className="card p-4 text-sm">
        <h2 className="mb-3 text-sm font-semibold">应用信息</h2>
        {info !== null && (
          <ul className="space-y-1 text-xs text-slate-500 dark:text-slate-400">
            <li>版本：{info.version}</li>
            <li>数据库位置：{info.dbPath}</li>
            <li>数据目录：{info.userDataPath}</li>
            <li>FTS5 全文搜索：{info.ftsAvailable ? '可用' : '不可用（已降级为 LIKE 查询）'}</li>
            <li>平台：{info.platform}</li>
          </ul>
        )}
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <button type="button" className="btn-ghost py-1 text-xs" onClick={() => void backupDb()}>
            <HardDriveDownload size={13} /> 备份数据库
          </button>
          <button type="button" className="btn-ghost py-1 text-xs" onClick={() => void openDataDir()}>
            <FolderOpen size={13} /> 打开数据文件夹
          </button>
          <span className="text-xs text-slate-400">
            {backupMsg ?? '全库在线备份（含题目/作答/笔记），建议定期执行'}
          </span>
        </div>
        {dataDirMsg !== null && <p className="mt-2 text-xs text-slate-500">{dataDirMsg}</p>}
      </section>

      {error !== null && <p className="text-sm text-red-600">{error}</p>}
    </div>
  );
}
