/**
 * renderer/src/lib/shortcuts.ts — 做题页快捷键配置（Q-1 / F19-10）。
 *
 * 快捷键保存在 app_kv（KV_KEY_PRACTICE_SHORTCUTS），纯函数负责校验 / 冲突检测 / 事件匹配，
 * 便于单元测试；PracticePage 只负责把匹配结果分发给 store，并在输入法组合状态给出提示。
 */
import { hasAnswerValue } from '@shared/text';

export type ShortcutAction = 'prev' | 'next' | 'submit' | 'uncertain' | 'finish';
export type OptionKeyMode = 'letter' | 'number' | 'both';

export interface ShortcutConfig {
  prev: string;
  next: string;
  submit: string;
  uncertain: string;
  finish: string;
  optionKeys: OptionKeyMode;
}

export const SHORTCUT_ACTIONS: readonly ShortcutAction[] = [
  'prev',
  'next',
  'submit',
  'uncertain',
  'finish'
] as const;

/** 非交卷动作（无修饰键）——用于冲突检测 */
export const PLAIN_SHORTCUT_ACTIONS: readonly ShortcutAction[] = [
  'prev',
  'next',
  'submit',
  'uncertain'
] as const;

export const SHORTCUT_ACTION_LABELS: Record<ShortcutAction, string> = {
  prev: '上一题',
  next: '下一题',
  submit: '提交本题',
  uncertain: '标记不确定',
  finish: '交卷'
};

export const SHORTCUT_OPTIONS: Record<ShortcutAction, readonly string[]> = {
  prev: ['ArrowLeft', 'ArrowUp', 'j', 'k'],
  next: ['ArrowRight', 'ArrowDown', 'l', ';'],
  submit: ['Enter', 's'],
  uncertain: ['?', 'u'],
  finish: ['Ctrl+Enter', 'Alt+Enter']
};

export const SHORTCUT_OPTION_LABELS: Record<string, string> = {
  ArrowLeft: '← 左方向键',
  ArrowRight: '→ 右方向键',
  ArrowUp: '↑ 上方向键',
  ArrowDown: '↓ 下方向键',
  Enter: 'Enter',
  '?': '?（问号）',
  'Ctrl+Enter': 'Ctrl/Cmd + Enter',
  'Alt+Enter': 'Alt + Enter',
  a: 'A',
  d: 'D',
  j: 'J',
  k: 'K',
  l: 'L',
  s: 'S',
  u: 'U',
  ';': ';（分号）'
};

export const OPTION_KEY_MODES: ReadonlyArray<{ value: OptionKeyMode; label: string }> = [
  { value: 'both', label: '字母 A–H 与数字 1–8 都可用' },
  { value: 'letter', label: '仅字母 A–H' },
  { value: 'number', label: '仅数字 1–8' }
];

export const DEFAULT_SHORTCUT_CONFIG: ShortcutConfig = {
  prev: 'ArrowLeft',
  next: 'ArrowRight',
  submit: 'Enter',
  uncertain: '?',
  finish: 'Ctrl+Enter',
  optionKeys: 'both'
};

/** 归一化绑定文本：单字符小写；Ctrl+Enter / Alt+Enter 固定写法；其余保持原名 */
export function normalizeBinding(raw: string): string {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower === 'ctrl+enter' || lower === 'ctrl/cmd+enter' || lower === 'meta+enter') {
    return 'Ctrl+Enter';
  }
  if (lower === 'alt+enter') return 'Alt+Enter';
  if (trimmed.length === 1) return trimmed.toLowerCase();
  if (trimmed === 'Enter' || trimmed.startsWith('Arrow')) return trimmed;
  return trimmed;
}

export function sanitizeShortcutConfig(raw: unknown): ShortcutConfig {
  const obj =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const pick = (action: ShortcutAction): string => {
    const value = obj[action];
    if (typeof value === 'string') {
      const normalized = normalizeBinding(value);
      if (SHORTCUT_OPTIONS[action].includes(normalized)) return normalized;
    }
    return DEFAULT_SHORTCUT_CONFIG[action];
  };
  const optionRaw = obj['optionKeys'];
  const optionKeys: OptionKeyMode =
    optionRaw === 'letter' || optionRaw === 'number' || optionRaw === 'both'
      ? optionRaw
      : DEFAULT_SHORTCUT_CONFIG.optionKeys;
  return {
    prev: pick('prev'),
    next: pick('next'),
    submit: pick('submit'),
    uncertain: pick('uncertain'),
    finish: pick('finish'),
    optionKeys
  };
}

export function parseShortcutConfig(raw: string | null | undefined): ShortcutConfig {
  if (raw === null || raw === undefined || raw.trim() === '') {
    return { ...DEFAULT_SHORTCUT_CONFIG };
  }
  try {
    return sanitizeShortcutConfig(JSON.parse(raw) as unknown);
  } catch {
    return { ...DEFAULT_SHORTCUT_CONFIG };
  }
}

export function serializeShortcutConfig(config: ShortcutConfig): string {
  return JSON.stringify(sanitizeShortcutConfig(config));
}

/** 单字符 A–H 在字母选项模式下会与选项选择冲突 */
function collidesWithOptionLetters(binding: string, mode: OptionKeyMode): boolean {
  if (mode === 'number') return false;
  return /^[a-h]$/.test(binding);
}

export interface ShortcutIssue {
  actions: ShortcutAction[];
  message: string;
}

/** 检测快捷键冲突：同一按键绑定多个动作，或字母绑定与选项字母 A–H 冲突 */
export function findShortcutIssues(config: ShortcutConfig): ShortcutIssue[] {
  const issues: ShortcutIssue[] = [];
  const plain = PLAIN_SHORTCUT_ACTIONS;
  const byBinding = new Map<string, ShortcutAction[]>();
  for (const action of plain) {
    const binding = config[action];
    if (collidesWithOptionLetters(binding, config.optionKeys)) {
      issues.push({
        actions: [action],
        message: `「${SHORTCUT_ACTION_LABELS[action]}」使用按键 ${binding.toUpperCase()} 与选项字母 A–H 冲突，请改绑或切换选项键为仅数字`
      });
    }
    const list = byBinding.get(binding) ?? [];
    list.push(action);
    byBinding.set(binding, list);
  }
  for (const [binding, actions] of byBinding) {
    if (actions.length > 1) {
      issues.push({
        actions,
        message: `${actions.map((a) => `「${SHORTCUT_ACTION_LABELS[a]}」`).join(' 与 ')}都绑定了 ${binding}`
      });
    }
  }
  return issues;
}

export interface ShortcutEventLike {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  defaultPrevented?: boolean;
}

export type ShortcutMatch =
  | { kind: 'action'; action: ShortcutAction }
  | { kind: 'ime-ignored' }
  | { kind: 'none' };

/** 事件 → 动作；输入法组合中返回 ime-ignored（调用方可显示「快捷键已暂停」提示） */
export function matchShortcut(event: ShortcutEventLike, config: ShortcutConfig): ShortcutMatch {
  if (event.defaultPrevented === true) return { kind: 'none' };
  if (event.isComposing === true) return { kind: 'ime-ignored' };
  const key = normalizeBinding(event.key);
  const ctrl = event.ctrlKey === true || event.metaKey === true;
  const alt = event.altKey === true;
  if (config.finish === 'Ctrl+Enter') {
    if (ctrl && !alt && key === 'Enter') return { kind: 'action', action: 'finish' };
  } else if (config.finish === 'Alt+Enter') {
    if (alt && !ctrl && key === 'Enter') return { kind: 'action', action: 'finish' };
  }
  if (ctrl || alt) return { kind: 'none' };
  for (const action of PLAIN_SHORTCUT_ACTIONS) {
    if (config[action] === key) return { kind: 'action', action };
  }
  return { kind: 'none' };
}

/** 选项按键 → 选项字母（A–H）；不支持的按键返回 null */
export function resolveOptionLetter(key: string, mode: OptionKeyMode): string | null {
  if (mode !== 'number' && /^[a-h]$/i.test(key)) return key.toUpperCase();
  if (mode !== 'letter' && /^[1-8]$/.test(key)) {
    return ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'][Number.parseInt(key, 10) - 1] ?? null;
  }
  return null;
}

export interface SubmitKeyQuestionState {
  submitted?: boolean;
  userAnswer?: string | readonly string[] | null;
}

/**
 * Enter/提交键的语义：「提交（已提交则下一题）」。
 * 延期判分（真题卷/组卷）单选选中即已提交，若仍走 submitCurrent 会重复提交并停在本题，
 * 导致「已提交则下一题」失效；只有确实尚未提交（或已清空答案）才执行提交。
 */
export function resolveSubmitKeyAction(
  per: SubmitKeyQuestionState | null | undefined
): 'submit' | 'next' {
  return per?.submitted === true && hasAnswerValue(per.userAnswer) ? 'next' : 'submit';
}
