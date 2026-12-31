/**
 * renderer/src/lib/i18n.tsx — 轻量 i18n 框架（Q-3 / F19-12）。
 *
 * 不引入第三方依赖：内置 zh-CN / en-US 词典、`t(key, vars)` 插值与回退、
 * `I18nProvider` 启动时从 app_kv（KV_KEY_LOCALE）读取语言并在切换时持久化、同步 <html lang>。
 * 页面中仍保留大量中文业务文案；本框架先覆盖应用外壳 / 导航 / 设置等公共文案，后续可按 key 渐进迁移。
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode
} from 'react';
import { KV_KEY_LOCALE } from '@shared/constants';
import { invoke } from '@renderer/lib/ipc';

export type Locale = 'zh-CN' | 'en-US';
export const SUPPORTED_LOCALES: readonly Locale[] = ['zh-CN', 'en-US'] as const;
export const DEFAULT_LOCALE: Locale = 'zh-CN';

const ZH_CN = {
  'app.name': '公考小究',
  'nav.aria': '主导航',
  'nav.home': '首页',
  'nav.analysis': '学习报告',
  'search.placeholder': '搜索试卷名称',
  'search.aria': '搜索试卷名称',
  'skipToContent': '跳到主要内容',
  'loading.page': '正在加载页面…',
  'settings.title': '设置',
  'settings.appearance': '外观',
  'settings.fontSize': '字号',
  'settings.font.small': '小',
  'settings.font.medium': '中',
  'settings.font.large': '大',
  'settings.theme': '主题',
  'settings.theme.light': '日间',
  'settings.theme.dark': '夜间',
  'settings.language': '语言',
  'settings.language.zh': '简体中文',
  'settings.language.en': 'English',
  'settings.practicePage': '做题页',
  'settings.shortcuts': '做题快捷键',
  'settings.appInfo': '应用信息'
} as const;

export type MessageKey = keyof typeof ZH_CN;

const EN_US: Record<MessageKey, string> = {
  'app.name': 'Gongkao Xiaojiu',
  'nav.aria': 'Main navigation',
  'nav.home': 'Home',
  'nav.analysis': 'Study report',
  'search.placeholder': 'Search paper name',
  'search.aria': 'Search paper name',
  skipToContent: 'Skip to main content',
  'loading.page': 'Loading page…',
  'settings.title': 'Settings',
  'settings.appearance': 'Appearance',
  'settings.fontSize': 'Font size',
  'settings.font.small': 'Small',
  'settings.font.medium': 'Medium',
  'settings.font.large': 'Large',
  'settings.theme': 'Theme',
  'settings.theme.light': 'Light',
  'settings.theme.dark': 'Dark',
  'settings.language': 'Language',
  'settings.language.zh': '简体中文',
  'settings.language.en': 'English',
  'settings.practicePage': 'Practice page',
  'settings.shortcuts': 'Practice shortcuts',
  'settings.appInfo': 'Application info'
};

export const MESSAGES: Record<Locale, Record<MessageKey, string>> = {
  'zh-CN': ZH_CN,
  'en-US': EN_US
};

export function normalizeLocale(raw: unknown): Locale {
  if (typeof raw !== 'string') return DEFAULT_LOCALE;
  const lower = raw.trim().toLowerCase();
  if (lower === 'en' || lower === 'en-us' || lower.startsWith('en-')) return 'en-US';
  return 'zh-CN';
}

/** 翻译：当前语言缺失时回退中文，再回退 key；支持 {name} 占位符 */
export function translate(
  locale: Locale,
  key: MessageKey | string,
  vars?: Record<string, string | number>
): string {
  const table = MESSAGES[locale] as Record<string, string | undefined>;
  const fallback = MESSAGES[DEFAULT_LOCALE] as Record<string, string | undefined>;
  let text = table[key] ?? fallback[key] ?? key;
  if (vars !== undefined) {
    for (const [name, value] of Object.entries(vars)) {
      text = text.replaceAll(`{${name}}`, String(value));
    }
  }
  return text;
}

export interface I18nContextValue {
  locale: Locale;
  setLocale: (next: Locale | string) => Promise<void>;
  t: (key: MessageKey | string, vars?: Record<string, string | number>) => string;
}

const I18nContext = createContext<I18nContextValue>({
  locale: DEFAULT_LOCALE,
  setLocale: async () => undefined,
  t: (key, vars) => translate(DEFAULT_LOCALE, key, vars)
});

export function I18nProvider({ children }: { children: ReactNode }): JSX.Element {
  const [locale, setLocaleState] = useState<Locale>(DEFAULT_LOCALE);

  const applyDocumentLang = (next: Locale): void => {
    if (typeof document !== 'undefined') document.documentElement.lang = next;
  };

  useEffect(() => {
    let cancelled = false;
    void invoke('settings:get', { key: KV_KEY_LOCALE })
      .then((res) => {
        if (cancelled) return;
        const next = normalizeLocale(res.value);
        setLocaleState(next);
        applyDocumentLang(next);
      })
      .catch(() => {
        /* 读取失败保持默认语言 */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const setLocale = useCallback(async (raw: Locale | string): Promise<void> => {
    const next = normalizeLocale(raw);
    setLocaleState(next);
    applyDocumentLang(next);
    try {
      await invoke('settings:set', { key: KV_KEY_LOCALE, value: next });
    } catch {
      /* 持久化失败仍保留本次界面语言切换，下次启动回到已保存值 */
    }
  }, []);

  const value = useMemo<I18nContextValue>(
    () => ({
      locale,
      setLocale,
      t: (key, vars) => translate(locale, key, vars)
    }),
    [locale, setLocale]
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}
