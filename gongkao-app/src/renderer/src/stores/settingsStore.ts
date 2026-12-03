/**
 * stores/settingsStore.ts — 外观设置（字号 / 主题 / 做题浏览模式）。
 * 持久化到主进程 app_kv（键 appearance），渲染进程不碰文件系统。
 */
import { create } from 'zustand';
import { invoke } from '@renderer/lib/ipc';
import { KV_KEY_APPEARANCE } from '@shared/constants';
import { isSubjectiveQuestionType, type QuestionType } from '@shared/types';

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

/** 外观读取/写入的竞态序号：写入会使进行中的读取失效。 */
let loadSeq = 0;

export const useSettingsStore = create<SettingsState>()((set, get) => ({
  appearance: { fontSize: 'md', theme: 'light', viewMode: 'single' },
  loaded: false,
  load: async () => {
    const seq = ++loadSeq;
    try {
      const res = await invoke('settings:get', { key: KV_KEY_APPEARANCE });
      // 用户在读取返回前已经修改外观：丢弃旧配置，不能覆盖刚改的值；
      // 但仍标记 loaded，避免做题页以为设置从未加载而反复重拉。
      if (seq !== loadSeq) {
        set({ loaded: true });
        return;
      }
      const appearance = parseAppearance(res.value);
      applyThemeToDom(appearance.theme, appearance.fontSize);
      set({ appearance, loaded: true });
    } catch {
      if (seq === loadSeq) set({ loaded: true });
    }
  },
  update: async (patch) => {
    loadSeq += 1;
    const previous = get().appearance;
    const next: Appearance = { ...previous, ...patch };
    applyThemeToDom(next.theme, next.fontSize);
    set({ appearance: next });
    try {
      await invoke('settings:set', { key: KV_KEY_APPEARANCE, value: JSON.stringify(next) });
    } catch (error) {
      console.warn('[settings] persist failed:', error);
      // 持久化失败时回滚界面，避免“看起来已切换、重启后又变回去”
      applyThemeToDom(previous.theme, previous.fontSize);
      set({ appearance: previous });
    }
  }
}));

/** 当前做题模式用到的工具：按类型判断是否进入“多题/材料分屏” */
export function preferMultiView(type: QuestionType): boolean {
  return isSubjectiveQuestionType(type);
}
