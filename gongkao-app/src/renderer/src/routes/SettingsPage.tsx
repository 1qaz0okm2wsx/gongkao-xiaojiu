/**
 * routes/SettingsPage.tsx — 设置（提示词 7/9）：
 * AI 配置（safeStorage 加密保存、只写不读）、外观、应用信息（数据库位置等）。
 */
import { useEffect, useState } from 'react';
import { invoke } from '@renderer/lib/ipc';
import { examCountdown, formatLocalDate, parseLocalDate } from '@renderer/lib/goalProgress';
import {
  AI_DEFAULT_BASE_URLS,
  AI_PROVIDER_LABELS,
  KV_KEY_PRACTICE_SHORTCUTS,
  KV_KEY_SHOW_QUESTION_NOTES
} from '@shared/constants';
import {
  DEFAULT_SHORTCUT_CONFIG,
  OPTION_KEY_MODES,
  SHORTCUT_ACTIONS,
  SHORTCUT_ACTION_LABELS,
  SHORTCUT_OPTION_LABELS,
  SHORTCUT_OPTIONS,
  findShortcutIssues,
  parseShortcutConfig,
  serializeShortcutConfig,
  type OptionKeyMode,
  type ShortcutConfig
} from '@renderer/lib/shortcuts';
import type { AiConfigView, AiProvider, ExamModule } from '@shared/types';
import { EXAM_MODULES, EXAM_MODULE_LABELS } from '@shared/types';
import { useSettingsStore } from '@renderer/stores/settingsStore';
import { useI18n, type Locale } from '@renderer/lib/i18n';
import { confirmDialog } from '@renderer/components/common/confirm';
import { HardDriveDownload, Save, FolderOpen, RotateCcw } from 'lucide-react';
import type { AppInfo } from '@shared/types';

function aiTargetKey(provider: AiProvider, baseUrl: string): string | null {
  try {
    return `${provider}|${new URL(baseUrl).origin}`;
  } catch {
    return null;
  }
}

export function SettingsPage(): JSX.Element {
  const appearance = useSettingsStore((s) => s.appearance);
  const updateAppearance = useSettingsStore((s) => s.update);
  const { locale, setLocale, t } = useI18n();

  const [config, setConfig] = useState<AiConfigView | null>(null);
  const [provider, setProvider] = useState<AiProvider>('openai_compatible');
  const [baseUrl, setBaseUrl] = useState(AI_DEFAULT_BASE_URLS['openai_compatible'] ?? '');
  const [model, setModel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [savedTip, setSavedTip] = useState(false);
  const [backupMsg, setBackupMsg] = useState<string | null>(null);
  const [dataDirMsg, setDataDirMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);
  // 密钥按 provider+origin 存储：只有当前表单目标与已保存配置一致时，
  // 才显示“已保存/清除密钥”，避免切到新端点后误以为旧 Key 仍然适用。
  const savedAiTarget = config === null ? null : aiTargetKey(config.provider, config.baseUrl);
  const currentAiTarget = aiTargetKey(provider, baseUrl);
  const keyAvailable =
    config?.hasKey === true && savedAiTarget !== null && savedAiTarget === currentAiTarget;

  const backupDb = async (): Promise<void> => {
    try {
      const res = await invoke('db:backup', {});
      setBackupMsg(res.savedPath !== null ? `已备份到 ${res.savedPath}` : '已取消备份');
    } catch (err) {
      setBackupMsg(`备份失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const restoreDb = async (): Promise<void> => {
    const confirmed = await confirmDialog({
      title: '从备份恢复数据库',
      message:
        '从备份恢复会覆盖当前全部题库、作答、笔记与学习目标。\n恢复前会自动把当前数据库复制一份安全副本，但仍建议先点击「备份数据库」。\n\n确定继续吗？',
      confirmText: '恢复',
      danger: true
    });
    if (!confirmed) return;

    setError(null);
    setRestoring(true);
    try {
      const res = await invoke('db:restore', {});
      if (!res.restored) return; // 用户在文件选择对话框中取消：不提示
      // F19-27：不再用阻塞式弹窗，提示写入行内消息后重新加载
      setBackupMsg('恢复成功，应用将重新加载…');
      window.setTimeout(() => window.location.reload(), 80);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRestoring(false);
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
  // 学习目标（粉笔「我的 vs 目标」体系）
  const [goalScore, setGoalScore] = useState(70);
  const [moduleTargets, setModuleTargets] = useState<Partial<Record<ExamModule, number>>>({});
  const [examDate, setExamDate] = useState<number | null>(null);
  const [goalSavedTip, setGoalSavedTip] = useState(false);
  /** 做题页解析下方「笔记输入框」开关（缺省开启） */
  const [showQuestionNotes, setShowQuestionNotes] = useState(true);
  const [notesSettingMsg, setNotesSettingMsg] = useState<string | null>(null);
  /** Q-1：做题快捷键配置 */
  const [shortcuts, setShortcuts] = useState<ShortcutConfig>(DEFAULT_SHORTCUT_CONFIG);
  const [shortcutMsg, setShortcutMsg] = useState<string | null>(null);

  const applyShortcuts = async (next: ShortcutConfig): Promise<void> => {
    const issues = findShortcutIssues(next);
    if (issues.length > 0) {
      setShortcutMsg(`无法保存：${issues.map((item) => item.message).join('；')}`);
      return;
    }
    setShortcutMsg(null);
    try {
      await invoke('settings:set', {
        key: KV_KEY_PRACTICE_SHORTCUTS,
        value: serializeShortcutConfig(next)
      });
      setShortcuts(next);
      setShortcutMsg('快捷键已保存');
    } catch (e) {
      setShortcutMsg(`保存失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  useEffect(() => {
    void invoke('settings:get', { key: KV_KEY_PRACTICE_SHORTCUTS })
      .then((res) => setShortcuts(parseShortcutConfig(res.value)))
      .catch(() => {
        /* 读取失败保持默认快捷键 */
      });
  }, []);

  const toggleQuestionNotes = async (next: boolean): Promise<void> => {
    setShowQuestionNotes(next);
    setNotesSettingMsg(null);
    try {
      await invoke('settings:set', {
        key: KV_KEY_SHOW_QUESTION_NOTES,
        value: next ? '1' : '0'
      });
      setNotesSettingMsg(next ? '已开启：解析下方显示笔记输入框' : '已关闭：解析下方不再显示笔记输入框');
    } catch (e) {
      setNotesSettingMsg(`保存失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  useEffect(() => {
    void invoke('settings:get', { key: KV_KEY_SHOW_QUESTION_NOTES })
      .then((res) => {
        // 缺省开启；只有显式 '0' 才关闭
        setShowQuestionNotes(res.value !== '0');
      })
      .catch(() => {
        /* 读取失败保持默认开启 */
      });
  }, []);

  useEffect(() => {
    const load = async (): Promise<void> => {
      try {
        const [cfgRes, infoRes, goalRes] = await Promise.all([
          invoke('ai:getConfig', {}),
          invoke('app:info', {}),
          invoke('goals:get', {})
        ]);
        setConfig(cfgRes.config);
        setProvider(cfgRes.config.provider);
        setBaseUrl(cfgRes.config.baseUrl);
        setModel(cfgRes.config.model);
        setInfo(infoRes.info);
        setGoalScore(goalRes.goal.targetScore);
        setModuleTargets(goalRes.goal.moduleTargets);
        setExamDate(goalRes.goal.examDate);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    };
    void load();
  }, []);

  const saveGoal = async (): Promise<void> => {
    setError(null);
    try {
      const res = await invoke('goals:set', {
        targetScore: goalScore,
        moduleTargets,
        // F-7：考试日期已可在上方日期控件编辑（清空 = null）
        examDate
      });
      setGoalScore(res.goal.targetScore);
      setModuleTargets(res.goal.moduleTargets);
      setExamDate(res.goal.examDate);
      setGoalSavedTip(true);
      setTimeout(() => setGoalSavedTip(false), 1500);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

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

  const clearAiKey = async (): Promise<void> => {
    if (
      !(await confirmDialog({
        title: '清除 AI 密钥',
        message: '确定清除已保存的 AI 密钥吗？清除后 AI 功能需要重新配置密钥。',
        confirmText: '清除',
        danger: true
      }))
    ) {
      return;
    }
    setError(null);
    try {
      await invoke('ai:setConfig', {
        provider: config?.provider ?? provider,
        baseUrl: config?.baseUrl ?? baseUrl,
        model: config?.model ?? model,
        apiKey: '',
        clearApiKey: true
      });
      setApiKey('');
      const cfgRes = await invoke('ai:getConfig', {});
      setConfig(cfgRes.config);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="mx-auto max-w-6xl p-6">
      <h1 className="text-xl font-bold">{t('settings.title')}</h1>

      <div className="mt-5 grid items-start gap-6 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
        <div className="min-w-0 space-y-6">
      {/* 学习目标（粉笔「我的 vs 目标」体系） */}
      <section className="card p-4">
        <h2 className="mb-1 text-sm font-semibold">学习目标</h2>
        <p className="mb-3 text-xs text-slate-400">
          用于分析页「正确率：我的 vs 目标」知识树。默认值参考粉笔（政治/常识/数量 65%、判断 75%、言语 82%、资料 88%）。
          考试日期为可选项，设置后显示倒计时，并按本地自然日保存。
        </p>
        <div className="space-y-3 text-sm">
          <label className="flex items-center gap-3">
            <span className="w-24 shrink-0 text-slate-500">目标总分</span>
            <input
              className="input w-28"
              type="number"
              min={1}
              max={100}
              value={goalScore}
              onChange={(e) => setGoalScore(Math.max(1, Math.min(100, Math.round(Number(e.target.value) || 70))))}
            />
            <span className="text-xs text-slate-400">/ 100</span>
          </label>
          <label className="flex items-center gap-3">
            <span className="w-24 shrink-0 text-slate-500">考试日期</span>
            <input
              className="input w-44"
              type="date"
              aria-label="考试日期"
              value={examDate !== null ? formatLocalDate(examDate) : ''}
              onChange={(e) => setExamDate(e.target.value === '' ? null : parseLocalDate(e.target.value))}
            />
            <span className="text-xs text-slate-400">
              {examCountdown(examDate, Date.now())?.label ?? '可选；设置后显示考试倒计时'}
            </span>
          </label>
          <div>
            <div className="mb-2 text-xs font-semibold text-slate-500">各模块目标正确率（%）</div>
            <div className="grid grid-cols-2 gap-x-6 gap-y-2 md:grid-cols-3">
              {EXAM_MODULES.filter((m) => !m.startsWith('shenlun')).map((m) => {
                const val = moduleTargets[m];
                const pct = val !== undefined ? Math.round(val * 100) : '';
                return (
                  <label key={m} className="flex items-center gap-2 text-xs">
                    <span className="w-20 shrink-0 truncate text-slate-600 dark:text-slate-300">
                      {EXAM_MODULE_LABELS[m]}
                    </span>
                    <input
                      className="input w-16 py-1 text-center"
                      type="number"
                      min={0}
                      max={100}
                      placeholder="65"
                      value={pct}
                      onChange={(e) => {
                        const raw = e.target.value;
                        setModuleTargets((prev) => {
                          const next = { ...prev };
                          if (raw === '') {
                            delete next[m];
                          } else {
                            const num = Math.max(0, Math.min(100, Number(raw) || 0));
                            next[m] = num / 100;
                          }
                          return next;
                        });
                      }}
                    />
                    <span className="text-slate-400">%</span>
                  </label>
                );
              })}
            </div>
          </div>
          <div className="flex items-center gap-3">
            <button type="button" className="btn-primary" onClick={() => void saveGoal()}>
              <Save size={14} /> 保存学习目标
            </button>
            <span className="text-xs text-green-600">{goalSavedTip ? '已保存 ✓' : ''}</span>
          </div>
        </div>
      </section>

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
              placeholder={keyAvailable ? '已保存（输入新值可覆盖，留空保持不变）' : 'sk-…（经 safeStorage 加密存储）'}
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
            />
          </label>
          <div className="flex items-center gap-3">
            <button type="button" className="btn-primary" onClick={() => void saveAi()}>
              <Save size={14} /> 保存 AI 配置
            </button>
            <span className="text-xs text-green-600">{savedTip ? '已保存 ✓' : ''}</span>
            {keyAvailable && (
              <>
                <button type="button" className="btn-outline text-xs" onClick={() => void clearAiKey()}>
                  清除密钥
                </button>
                <span className="text-xs text-slate-400">已配置密钥（密钥永不出主进程）</span>
              </>
            )}
          </div>
          <p className="text-xs text-slate-400">
            所有 AI 请求 30 秒超时、最多重试 1 次；失败自动降级为规则模式。Prompt 不含本地路径与设备信息。
          </p>
        </div>
      </section>

        </div>

        <div className="min-w-0 space-y-6">
      {/* 外观 */}
      <section className="card p-4">
        <h2 className="mb-3 text-sm font-semibold">{t('settings.appearance')}</h2>
        <div className="flex flex-wrap items-center gap-4 text-sm">
          <div className="flex items-center gap-2" role="group" aria-label={t('settings.fontSize')}>
            <span className="text-slate-500">{t('settings.fontSize')}</span>
            {(['sm', 'md', 'lg'] as const).map((fs) => (
              <button
                key={fs}
                type="button"
                aria-pressed={appearance.fontSize === fs}
                className={`chip ${appearance.fontSize === fs ? 'border-blue-500 text-blue-600' : 'border-slate-300'}`}
                onClick={() => void updateAppearance({ fontSize: fs })}
              >
                {fs === 'sm'
                  ? t('settings.font.small')
                  : fs === 'md'
                    ? t('settings.font.medium')
                    : t('settings.font.large')}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2" role="group" aria-label={t('settings.theme')}>
            <span className="text-slate-500">{t('settings.theme')}</span>
            {(['light', 'dark'] as const).map((theme) => (
              <button
                key={theme}
                type="button"
                aria-pressed={appearance.theme === theme}
                className={`chip ${appearance.theme === theme ? 'border-blue-500 text-blue-600' : 'border-slate-300'}`}
                onClick={() => void updateAppearance({ theme })}
              >
                {theme === 'light' ? t('settings.theme.light') : t('settings.theme.dark')}
              </button>
            ))}
          </div>
          <label className="flex items-center gap-2">
            <span className="text-slate-500">{t('settings.language')}</span>
            <select
              aria-label={t('settings.language')}
              className="input h-8 w-32 py-0 text-xs"
              value={locale}
              onChange={(e) => void setLocale(e.target.value as Locale)}
            >
              <option value="zh-CN">{t('settings.language.zh')}</option>
              <option value="en-US">{t('settings.language.en')}</option>
            </select>
          </label>
        </div>
      </section>

      <section className="card p-4">
        <h2 className="mb-1 text-sm font-semibold">{t('settings.practicePage')}</h2>
        <label className="flex cursor-pointer items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={showQuestionNotes}
            onChange={(e) => void toggleQuestionNotes(e.target.checked)}
          />
          <span>
            在答案解析下方显示笔记输入框
            <span className="mt-0.5 block text-xs text-slate-400">
              打开后可在解析下方直接输入笔记，停止输入 3 秒或离开页面自动保存；关闭后仍可通过题头笔记按钮编辑。
            </span>
          </span>
        </label>
        {notesSettingMsg !== null && <p className="mt-2 text-xs text-slate-500">{notesSettingMsg}</p>}
      </section>

      <section className="card p-4">
        <h2 className="mb-1 text-sm font-semibold">{t('settings.shortcuts')}</h2>
        <p className="mb-3 text-xs text-slate-400">
          自定义做题页按键（保存后下次进入做题页生效）；中文输入法组合输入时快捷键自动暂停并显示提示。
          字母键 A–H 与选项绑定冲突时无法保存，可改用仅数字 1–8。
        </p>
        <div className="grid gap-2 text-sm sm:grid-cols-2">
          {SHORTCUT_ACTIONS.map((action) => (
            <label key={action} className="flex items-center justify-between gap-3">
              <span>{SHORTCUT_ACTION_LABELS[action]}</span>
              <select
                aria-label={`${SHORTCUT_ACTION_LABELS[action]}快捷键`}
                className="input w-44"
                value={shortcuts[action]}
                onChange={(e) => void applyShortcuts({ ...shortcuts, [action]: e.target.value })}
              >
                {SHORTCUT_OPTIONS[action].map((option) => (
                  <option key={option} value={option}>
                    {SHORTCUT_OPTION_LABELS[option] ?? option}
                  </option>
                ))}
              </select>
            </label>
          ))}
          <label className="flex items-center justify-between gap-3">
            <span>选择题选项键</span>
            <select
              aria-label="选择题选项键模式"
              className="input w-44"
              value={shortcuts.optionKeys}
              onChange={(e) =>
                void applyShortcuts({ ...shortcuts, optionKeys: e.target.value as OptionKeyMode })
              }
            >
              {OPTION_KEY_MODES.map((mode) => (
                <option key={mode.value} value={mode.value}>
                  {mode.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        {shortcutMsg !== null && (
          <p role="status" className="mt-2 text-xs text-slate-500">
            {shortcutMsg}
          </p>
        )}
      </section>

      {/* 应用信息 */}
      <section className="card p-4 text-sm">
        <h2 className="mb-3 text-sm font-semibold">{t('settings.appInfo')}</h2>
        {info !== null && (
          <ul className="space-y-1 text-xs text-slate-500 dark:text-slate-400">
            <li>版本：{info.version}</li>
            <li>数据库位置：{info.dbPath}</li>
            <li>数据目录：{info.userDataPath}</li>
            <li>个人数据 JSON：{info.personalDataPath}</li>
            <li>FTS5 全文搜索：{info.ftsAvailable ? '可用' : '不可用（已降级为 LIKE 查询）'}</li>
            <li>平台：{info.platform}</li>
          </ul>
        )}
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <button type="button" className="btn-ghost py-1 text-xs" onClick={() => void backupDb()}>
            <HardDriveDownload size={13} /> 备份数据库
          </button>
          <button
            type="button"
            className="btn-ghost py-1 text-xs"
            disabled={restoring}
            onClick={() => void restoreDb()}
          >
            <RotateCcw size={13} /> {restoring ? '恢复中…' : '从备份恢复'}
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

        </div>
      </div>

      {error !== null && <p className="text-sm text-red-600">{error}</p>}
    </div>
  );
}
