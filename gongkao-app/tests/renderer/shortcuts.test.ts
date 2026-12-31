import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SHORTCUT_CONFIG,
  findShortcutIssues,
  matchShortcut,
  normalizeBinding,
  parseShortcutConfig,
  resolveOptionLetter,
  resolveSubmitKeyAction,
  sanitizeShortcutConfig,
  serializeShortcutConfig,
  type ShortcutConfig
} from '@renderer/lib/shortcuts';

describe('shortcuts 配置校验', () => {
  it('默认配置：方向键翻题、Enter 提交、? 标不确定、Ctrl+Enter 交卷、字母与数字选项都可用', () => {
    expect(DEFAULT_SHORTCUT_CONFIG).toMatchObject({
      prev: 'ArrowLeft',
      next: 'ArrowRight',
      submit: 'Enter',
      uncertain: '?',
      finish: 'Ctrl+Enter',
      optionKeys: 'both'
    });
    expect(serializeShortcutConfig(DEFAULT_SHORTCUT_CONFIG)).toContain('"finish":"Ctrl+Enter"');
  });

  it('sanitize：非法值回退默认，合法自定义保留；大小写/别名归一化', () => {
    expect(normalizeBinding('J')).toBe('j');
    expect(normalizeBinding('ctrl+enter')).toBe('Ctrl+Enter');
    expect(normalizeBinding('meta+enter')).toBe('Ctrl+Enter');
    expect(
      sanitizeShortcutConfig({
        prev: 'j',
        next: 'l',
        submit: 's',
        uncertain: 'u',
        finish: 'alt+enter',
        optionKeys: 'number'
      })
    ).toEqual({
      prev: 'j',
      next: 'l',
      submit: 's',
      uncertain: 'u',
      finish: 'Alt+Enter',
      optionKeys: 'number'
    });
    // 不在该动作允许列表里的绑定回退默认
    expect(sanitizeShortcutConfig({ prev: 'ArrowRight', next: 'nope', finish: 'Enter' })).toEqual(
      DEFAULT_SHORTCUT_CONFIG
    );
    expect(sanitizeShortcutConfig(null)).toEqual(DEFAULT_SHORTCUT_CONFIG);
    expect(sanitizeShortcutConfig({ optionKeys: 'weird' }).optionKeys).toBe('both');
  });

  it('parseShortcutConfig：空/坏 JSON 回退默认，合法 JSON 生效', () => {
    expect(parseShortcutConfig(null)).toEqual(DEFAULT_SHORTCUT_CONFIG);
    expect(parseShortcutConfig('{bad')).toEqual(DEFAULT_SHORTCUT_CONFIG);
    const json = serializeShortcutConfig({ ...DEFAULT_SHORTCUT_CONFIG, prev: 'k', optionKeys: 'letter' });
    expect(parseShortcutConfig(json)).toMatchObject({ prev: 'k', optionKeys: 'letter' });
  });

  it('findShortcutIssues：重复绑定与字母选项冲突均能检测', () => {
    const ok: ShortcutConfig = { ...DEFAULT_SHORTCUT_CONFIG, prev: 'j', next: 'l' };
    expect(findShortcutIssues(ok)).toEqual([]);
    const dup: ShortcutConfig = { ...DEFAULT_SHORTCUT_CONFIG, prev: 'k', next: 'k' };
    expect(findShortcutIssues(dup).some((issue) => issue.message.includes('都绑定了 k'))).toBe(true);
    const letterConflict: ShortcutConfig = { ...DEFAULT_SHORTCUT_CONFIG, prev: 'a' };
    expect(findShortcutIssues(letterConflict).some((i) => i.message.includes('选项字母'))).toBe(true);
    // 仅数字选项时字母绑定不冲突
    expect(findShortcutIssues({ ...letterConflict, optionKeys: 'number' })).toEqual([]);
  });
});

describe('shortcuts 事件匹配', () => {
  it('matchShortcut：默认动作与自定义动作均按配置命中', () => {
    const config = DEFAULT_SHORTCUT_CONFIG;
    expect(matchShortcut({ key: 'ArrowLeft' }, config)).toEqual({ kind: 'action', action: 'prev' });
    expect(matchShortcut({ key: 'ArrowRight' }, config)).toEqual({ kind: 'action', action: 'next' });
    expect(matchShortcut({ key: 'Enter' }, config)).toEqual({ kind: 'action', action: 'submit' });
    expect(matchShortcut({ key: '?', shiftKey: true }, config)).toEqual({
      kind: 'action',
      action: 'uncertain'
    });
    expect(matchShortcut({ key: 'Enter', ctrlKey: true }, config)).toEqual({
      kind: 'action',
      action: 'finish'
    });
    expect(matchShortcut({ key: 'Enter', metaKey: true }, config)).toEqual({
      kind: 'action',
      action: 'finish'
    });
    const custom: ShortcutConfig = {
      prev: 'j',
      next: 'l',
      submit: 's',
      uncertain: 'u',
      finish: 'Alt+Enter',
      optionKeys: 'both'
    };
    expect(matchShortcut({ key: 'J' }, custom)).toEqual({ kind: 'action', action: 'prev' });
    expect(matchShortcut({ key: 'l' }, custom)).toEqual({ kind: 'action', action: 'next' });
    expect(matchShortcut({ key: 's' }, custom)).toEqual({ kind: 'action', action: 'submit' });
    expect(matchShortcut({ key: 'u' }, custom)).toEqual({ kind: 'action', action: 'uncertain' });
    expect(matchShortcut({ key: 'Enter', altKey: true }, custom)).toEqual({
      kind: 'action',
      action: 'finish'
    });
    // 换绑后旧默认键不再触发
    expect(matchShortcut({ key: 'ArrowLeft' }, custom)).toEqual({ kind: 'none' });
    expect(matchShortcut({ key: 'Enter', ctrlKey: true }, custom)).toEqual({ kind: 'none' });
    // Ctrl+A 这类组合键绝不匹配普通动作
    expect(matchShortcut({ key: 'a', ctrlKey: true }, config)).toEqual({ kind: 'none' });
  });

  it('matchShortcut：输入法组合 / 已处理事件不触发动作', () => {
    expect(matchShortcut({ key: 'a', isComposing: true }, DEFAULT_SHORTCUT_CONFIG)).toEqual({
      kind: 'ime-ignored'
    });
    expect(
      matchShortcut({ key: 'a', defaultPrevented: true }, DEFAULT_SHORTCUT_CONFIG)
    ).toEqual({ kind: 'none' });
    expect(
      matchShortcut({ key: 'Enter', ctrlKey: true, isComposing: true }, DEFAULT_SHORTCUT_CONFIG)
    ).toEqual({ kind: 'ime-ignored' });
  });

  it('resolveOptionLetter：字母/数字/两者模式', () => {
    expect(resolveOptionLetter('a', 'both')).toBe('A');
    expect(resolveOptionLetter('H', 'both')).toBe('H');
    expect(resolveOptionLetter('1', 'both')).toBe('A');
    expect(resolveOptionLetter('8', 'both')).toBe('H');
    expect(resolveOptionLetter('a', 'letter')).toBe('A');
    expect(resolveOptionLetter('1', 'letter')).toBeNull();
    expect(resolveOptionLetter('b', 'number')).toBeNull();
    expect(resolveOptionLetter('2', 'number')).toBe('B');
    expect(resolveOptionLetter('i', 'both')).toBeNull();
    expect(resolveOptionLetter('9', 'both')).toBeNull();
    expect(resolveOptionLetter('Enter', 'both')).toBeNull();
  });

  it('resolveSubmitKeyAction：已提交（含延期判分已选答案）按 Enter 应下一题，未答/清空仍提交', () => {
    expect(resolveSubmitKeyAction(undefined)).toBe('submit');
    expect(resolveSubmitKeyAction({ submitted: false, userAnswer: 'A' })).toBe('submit');
    expect(resolveSubmitKeyAction({ submitted: true, userAnswer: null })).toBe('submit');
    expect(resolveSubmitKeyAction({ submitted: true, userAnswer: '' })).toBe('submit');
    expect(resolveSubmitKeyAction({ submitted: true, userAnswer: [] })).toBe('submit');
    expect(resolveSubmitKeyAction({ submitted: true, userAnswer: 'A' })).toBe('next');
    expect(resolveSubmitKeyAction({ submitted: true, userAnswer: ['A', 'C'] })).toBe('next');
  });
});
