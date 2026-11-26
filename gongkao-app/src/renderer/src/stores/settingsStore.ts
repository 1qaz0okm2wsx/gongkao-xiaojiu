/**
 * stores/settingsStore.ts — 外观设置（字号 / 主题 / 做题浏览模式）。
 * 持久化到主进程 app_kv（键 appearance），渲染进程不碰文件系统。
 */
import { create } from 'zustand';
import { invoke } from '@renderer/lib/ipc';
import { KV_KEY_APPEARANCE } from '@shared/constants';
import type { QuestionType } from '@shared/types';

export type FontSize = 'sm' | 'md' | 'lg';
export type ThemeMode = 'light' | 'dark';
export type ViewMode = 'single' | 'multi';

export interface Appearance {
  fontSize: FontSize;
  theme: ThemeMode;
  viewMode: ViewMode;
}

interface SettingsState {
  appearance: Appearance;
  loaded: boolean;
  load: () => Promise<void>;
  update: (patch: Partial<Appearance>) => Promise<void>;
}

interface AppearanceShape {
  fontSize?: unknown;
  theme?: unknown;
  viewMode?: unknown;
}

function parseAppearance(value: string | null): Appearance {
  const fallback: Appearance = { fontSize: 'md', theme: 'light', viewMode: 'single' };
  if (value === null) return fallback;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== 'object' || parsed === null) return fallback;
    const obj = parsed as AppearanceShape;
    const isFont = (v: unknown): v is FontSize => v === 'sm' || v === 'md' || v === 'lg';
    const isTheme = (v: unknown): v is ThemeMode => v === 'light' || v === 'dark';
    const isView = (v: unknown): v is ViewMode => v === 'single' || v === 'multi';
    return {
      fontSize: isFont(obj.fontSize) ? obj.fontSize : 'md',
      theme: isTheme(obj.theme) ? obj.theme : 'light',
      viewMode: isView(obj.viewMode) ? obj.viewMode : 'single'
    };
  } catch {
    return fallback;
  }
}

function applyThemeToDom(theme: ThemeMode, fontSize: FontSize): void {
  const root = document.documentElement;
  root.classList.toggle('dark', theme === 'dark');
  const sizeClass = fontSize === 'sm' ? '15px' : fontSize === 'lg' ? '19px' : '17px';
  root.style.fontSize = sizeClass;
}

export const useSettingsStore = create<SettingsState>()((set, get) => ({
  appearance: { fontSize: 'md', theme: 'light', viewMode: 'single' },
  loaded: false,
  load: async () => {
    try {
      const res = await invoke('settings:get', { key: KV_KEY_APPEARANCE });
      const appearance = parseAppearance(res.value);
      applyThemeToDom(appearance.theme, appearance.fontSize);
      set({ appearance, loaded: true });
    } catch {
      set({ loaded: true });
    }
  },
  update: async (patch) => {
    const next: Appearance = { ...get().appearance, ...patch };
    applyThemeToDom(next.theme, next.fontSize);
    set({ appearance: next });
    try {
      await invoke('settings:set', { key: KV_KEY_APPEARANCE, value: JSON.stringify(next) });
    } catch (error) {
      console.warn('[settings] persist failed:', error);
    }
  }
}));

/** 当前做题模式用到的工具：按类型判断是否进入“多题/材料分屏” */
export function preferMultiView(type: QuestionType): boolean {
  return type === 'essay' || type === 'subjective';
}
